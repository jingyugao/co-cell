import { test, expect } from './fixture.mjs';

const row = (page, name) => page.getByRole('article', { name, exact: true });
const button = (container, name) => container.getByRole('button', { name, exact: true });

test('registered WSL workspace opens from list and detail without execution or Sandbox actions', async ({ page, ui }) => {
  ui.projects.set('registered', {
    ...ui.projects.get('other'), id: 'registered', name: 'Connector 工作区', executionMode: 'local',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'offline' },
  });
  await page.goto('/#projects');
  const project = row(page, 'Connector 工作区');
  await expect(project.getByText('/src/example', { exact: true })).toBeVisible();
  await expect(project).toContainText('开发机');
  await expect(project).toContainText('离线');
  const sandboxAction = /Checkpoint|释放运行环境|磁盘备份|手动归档|恢复运行|新建 Sandbox/;
  await expect(project.getByRole('button', { name: sandboxAction })).toHaveCount(0);
  await button(project, '进入项目').click({ timeout: 3_000 });
  await expect(page).toHaveURL(/\/projects\/registered$/);
  await expect(page.getByRole('status').filter({ hasText: /Connector.*尚未支持 Agent 执行/ })).toBeVisible();
  await expect(ui.editor).toHaveCount(0);
  await expect(button(page, '发送任务')).toHaveCount(0);

  await page.goto('/#projects');
  await project.getByRole('link', { name: '项目详情' }).click();
  await expect(page).toHaveURL(/\/projects\/registered\/manage$/);
  await expect(page.getByRole('region', { name: '运行环境' })).toContainText('WSL');
  await expect(page.getByRole('region', { name: '运行环境' })).toContainText('离线');
  await expect(page.getByText('本地运行', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '备份与记录' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: sandboxAction })).toHaveCount(0);
  await page.getByRole('tab', { name: '配置' }).click();
  await expect(page.getByRole('region', { name: 'Agent 配置' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: sandboxAction })).toHaveCount(0);
  await button(page, '进入项目').click();
  await expect(page).toHaveURL(/\/projects\/registered$/);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

test('project list title opens more actions while the workspace button opens chat', async ({ page, ui }) => {
  await page.goto('/#projects');
  const project = row(page, '另一个项目');
  await expect(project.getByText('Cellbox', { exact: true })).toBeVisible();
  await expect(project.locator('button.primary-button')).toHaveCount(1);
  await expect(project.getByText('进行中', { exact: true })).toBeVisible();
  await expect(project.getByText('空闲', { exact: true })).toBeVisible();
  await expect(project.getByText('运行中', { exact: true })).toBeVisible();
  await expect(project.getByText('暂无备份', { exact: true })).toBeVisible();
  await expect(project.getByRole('combobox')).toHaveCount(0);
  await expect(project.getByRole('button', { name: /Checkpoint|释放运行环境|磁盘备份|手动归档/ })).toHaveCount(0);

  await button(project, '另一个项目').click();
  await expect(project.getByRole('group', { name: '更多项目操作' })).toBeVisible();
  await expect(page).toHaveURL(/#projects$/);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
  await button(project, '进入项目').click();
  await expect(page).toHaveURL(/\/projects\/other$/);
  await expect(ui.editor).toBeEditable();
  await expect.poll(() => ui.count('POST', '/api/projects/other/sandbox/ensure-awake')).toBe(1);
  expect(ui.calls.filter(call => call.method !== 'GET').map(call => call.path))
    .toEqual(['/api/projects/other/sandbox/ensure-awake']);
});

test('WSL can complete and archive through project actions while the Runtime stays online', async ({ page, ui }) => {
  ui.projects.set('registered', {
    ...ui.projects.get('other'), id: 'registered', name: 'WSL 生命周期', executionMode: 'local', runtimeType: 'wsl',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workspaceBindingStatus: 'bound', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online' }, hostExecution: 'connector',
  });
  const session = ui.sessions.get('old-session');
  session.projectId = 'registered';
  session.turns = [{ id: 'archived-turn', prompt: '归档前的问题', images: [], status: 'completed',
    items: [{ id: 'archived-answer', type: 'agent_message', text: '归档后仍能查看的回答' }], startedAt: session.createdAt }];
  await page.goto('/projects/registered/manage');
  const lifecycle = page.getByRole('region', { name: '项目操作' });
  const environment = page.getByRole('region', { name: '运行环境' });
  await expect(button(lifecycle, '标记已完成')).toBeEnabled({ timeout: 3_000 });
  await expect(button(lifecycle, '归档项目')).toBeEnabled();
  await button(lifecycle, '标记已完成').click();
  await expect(button(lifecycle, '恢复使用中')).toBeEnabled();
  await expect(environment).toContainText('已绑定');
  await expect(environment).toContainText('在线');
  page.once('dialog', dialog => dialog.accept());
  await button(lifecycle, '归档项目').click();
  await expect(lifecycle).toContainText('Workspace 保持绑定和只读');
  await expect(environment).toContainText('已绑定（只读）');
  await expect(environment).toContainText('在线');
  await expect(button(page, '进入项目')).toHaveCount(0);
  expect(ui.calls.filter(call => call.method !== 'GET').map(call => `${call.method} ${call.path}`)).toEqual([
    'PATCH /api/projects/registered', 'POST /api/projects/registered/archive',
  ]);
  await page.getByRole('tab', { name: '会话', exact: true }).click();
  await button(page, '旧会话').click();
  await expect(page).toHaveURL(/\/sessions\/old-session$/);
  await expect(page.getByText('归档后仍能查看的回答')).toBeVisible();
  await expect(ui.editor).toBeDisabled();
  await page.reload();
  await expect(page.getByText('归档后仍能查看的回答')).toBeVisible();
});

test('project list search and lifecycle filters work at 320px', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const longName = '项目' + 'LongName'.repeat(12);
  Object.assign(ui.projects.get('other'), {
    name: longName,
    requirementUrl: 'https://example.test/requirement/' + 'identifier'.repeat(25),
    agentInstallation: { agentId: 'custom-agent', revision: 'a'.repeat(64) },
    sessionCount: 3,
  });
  ui.addCompletedProject();
  ui.projects.set('archived', {
    ...ui.projects.get('paused'), id: 'archived', name: '归档项目', status: 'archived',
    sandbox: undefined, archivedAt: '2026-01-05T00:00:00Z',
  });

  await page.goto('/#projects');
  const project = row(page, longName);
  const search = page.getByRole('textbox', { name: '搜索项目' });
  await expect(project.getByRole('link', { name: /飞书需求/ })).toBeVisible();
  await expect(project.getByText('3 个会话', { exact: true })).toBeVisible();
  await button(project, '更多').click();
  await expect(project.getByRole('group', { name: '更多项目操作' })).toBeVisible();
  const widths = await project.evaluate(element => {
    const scroll = element.closest('.projects-scroll');
    return {
      viewport: window.innerWidth,
      page: document.documentElement.scrollWidth,
      container: scroll.scrollWidth - scroll.clientWidth,
      row: element.scrollWidth - element.clientWidth,
    };
  });
  expect(widths).toEqual({ viewport: 320, page: 320, container: 0, row: 0 });

  await search.fill(' OTHER-BOX ');
  await expect(project).toBeVisible();
  await expect(row(page, '暂停项目')).toHaveCount(0);
  await search.fill('requirement/identifier');
  await expect(project).toBeVisible();
  await page.getByRole('button', { name: /^已完成 1$/ }).click();
  await expect(page.getByText('没有匹配的项目')).toBeVisible();
  await search.clear();
  await expect(button(row(page, '已完成项目'), '恢复使用中')).toBeVisible();
  await page.getByRole('button', { name: /^归档 1$/ }).click();
  const archived = row(page, '归档项目');
  await expect(archived.getByText('已归档', { exact: true })).toBeVisible();
  await expect(page.locator('.project-week-group').filter({ has: archived })).toHaveCount(1);
  await expect(project).toHaveCount(0);
});

test('project list resumes a paused Box once while disk backup is running', async ({ page, ui }) => {
  ui.projects.get('paused').sandboxBackup = {
    id: 'backup', sandboxId: 'paused-box', status: 'running', phase: '上传中', updatedAt: '2026-01-01T00:00:00Z',
  };
  await page.goto('/#projects');
  const paused = row(page, '暂停项目');
  await expect(paused.getByText('备份中', { exact: true })).toBeVisible();
  await expect(paused.locator('button.primary-button')).toHaveText('恢复运行');
  await button(paused, '恢复运行').click();
  await expect.poll(() => ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
  await ui.complete('paused');
  await expect(paused.locator('button.primary-button')).toHaveText('进入项目');
  expect(ui.count('POST', '/api/projects/paused/sandbox/resume')).toBe(1);
});

test('project list reports an unconfirmed resume and only refreshes on review', async ({ page, ui }) => {
  ui.disconnectResume('paused');
  await page.goto('/#projects');
  const paused = row(page, '暂停项目');
  await button(paused, '恢复运行').click();
  await expect(paused.getByRole('alert')).toHaveText('恢复运行结果待确认，请刷新项目状态。');

  await button(paused, '查看状态').click();
  const details = paused.getByRole('group', { name: '更多项目操作' });
  await expect(details).toBeVisible();
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects'
    && response.request().method() === 'GET');
  await button(details, '刷新状态').click();
  await refresh;
  expect(ui.calls.filter(call => call.method !== 'GET').map(call => call.path))
    .toEqual(['/api/projects/paused/sandbox/resume']);
});

test('project list requires restore confirmation and wraps failures at 320px', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const project = ui.projects.get('other');
  project.sandbox.status = 'unavailable';
  project.latestBackup = { createdAt: '2026-01-01T00:00:00Z', sizeBytes: 42, sha256: 'a'.repeat(64) };
  await page.goto('/#projects');
  const unavailable = row(page, '另一个项目');
  const restore = button(unavailable, '从备份恢复');
  const restorePath = '/api/projects/other/sandbox/restore';

  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('恢复会创建新的 Sandbox 和新的挂载盘，原挂载盘保留');
    await dialog.dismiss();
  });
  await restore.click();
  expect(ui.count('POST', restorePath)).toBe(0);

  page.once('dialog', dialog => dialog.accept());
  await restore.click();
  await expect.poll(() => ui.count('POST', restorePath)).toBe(1);
  const message = 'restore-failed-'.repeat(28);
  await ui.fail('other', message);
  await expect(unavailable.getByRole('alert')).toContainText(message);
  expect(await unavailable.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  expect(ui.count('POST', restorePath)).toBe(1);
});


test('registered Host imports selected conversations with stable per-row request IDs', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', name: 'Connector 执行', executionMode: 'local',
    runtimeId: 'host-1', workspaceId: 'workspace-1', hostExecution: 'connector', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['codex', 'claude-code'] } };
  ui.projects.set(project.id, project);
  const settings = { executionMode: 'local', workingDirectory: project.workingDirectory, model: 'WSL 默认', modelEntryId: 'host-connector',
    modelReasoningEffort: 'medium', sandboxMode: 'workspace-write', webSearchMode: 'disabled', networkAccessEnabled: false };
  await page.route('**/api/config?projectId=registered', route => route.fulfill({ json: {
    defaults: settings, models: ['WSL 默认'], modelOptions: [{ id: 'host-connector', model: 'WSL 默认', label: 'WSL 默认' }],
    claudeModelOptions: [{ id: 'host-connector', model: 'WSL 默认', label: 'WSL 默认' }],
    sandbox: { enabled: true, workingDirectory: '/home/agent/workspace' }, codexVersion: 'test', auth: 'local-codex',
    capabilities: { codex: true, claudeCode: true, nativeWebSocket: false, sandboxPreviews: false },
  } }));
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  const requests = [];
  await page.route('**/api/projects/registered/native-conversations**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET') {
      const claude = url.searchParams.get('agentKind') === 'claude-code';
      const secondPage = url.searchParams.has('cursor');
      const number = claude ? '3' : secondPage ? '2' : '1';
      return route.fulfill({ json: { conversations: [{ nativeId: `00000000-0000-4000-8000-00000000000${number}`,
        title: `已有对话 ${number}`, updatedAt: '2026-01-01T00:00:00Z' }], nextCursor: !claude && !secondPage ? 'next' : null } });
    }
    const body = request.postDataJSON(); requests.push(body);
    if (requests.length === 1) return route.fulfill({ status: 503, json: { code: 'UNKNOWN_OUTCOME', error: '导入结果未知，请重试查询' } });
    const results = body.conversations.map(item => {
      if (requests.length === 2 && item.agentKind === 'claude-code') return { requestId: item.requestId, error: '暂时不可用' };
      const previous = ui.sessions.get(`session-${item.sourceNativeId}`);
      if (previous) return { requestId: item.requestId, session: previous, existing: true };
      const session = { id: `session-${item.sourceNativeId}`, projectId: project.id, title: item.title, threadId: item.sourceNativeId,
        agentKind: item.agentKind, status: 'idle', settings, turns: [], archivedAt: null, startedAt: '2026-01-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
      ui.sessions.set(session.id, session);
      return { requestId: item.requestId, session };
    });
    return route.fulfill({ status: 201, json: { results } });
  });
  await page.goto('/projects/registered');
  await expect(ui.editor).toBeEditable();
  await page.getByRole('button', { name: '导入对话', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '导入原生对话' });
  await expect(dialog).toContainText('导入后可在网页查看原对话');
  await expect(dialog).toContainText('请退出后再从网页继续');
  await dialog.getByRole('checkbox', { name: /已有对话 1/ }).check();
  await dialog.getByRole('button', { name: '加载更多' }).click();
  await dialog.getByRole('checkbox', { name: /已有对话 2/ }).check();
  await dialog.getByRole('combobox', { name: '导入的执行引擎' }).selectOption('claude-code');
  await dialog.getByRole('checkbox', { name: /已有对话 3/ }).check();
  await expect(dialog).toContainText('已选择 3 / 12 条对话');
  await dialog.getByRole('button', { name: '导入 3 条对话' }).click();
  await expect(dialog.getByRole('alert')).toContainText('导入结果未知');
  await dialog.getByRole('button', { name: '导入 3 条对话' }).click();
  await expect(dialog.getByText('暂时不可用', { exact: true })).toBeVisible();
  await expect(dialog).toContainText('已选择 1 / 12 条对话');
  expect(requests[0]).toEqual(requests[1]);
  expect(requests[1].confirmed).toBe(true);
  expect(requests[1].conversations.map(item => item.agentKind)).toEqual(['codex', 'codex', 'claude-code']);
  await dialog.getByRole('button', { name: '导入 1 条对话' }).click();
  await expect(dialog).toHaveCount(0);
  expect(requests[2].conversations).toEqual([requests[1].conversations[2]]);
  await expect(page.locator('.breadcrumbs strong')).toHaveText('已有对话 3');
  await page.getByRole('button', { name: '导入对话', exact: true }).click();
  await dialog.getByRole('checkbox', { name: /已有对话 1/ }).check();
  await dialog.getByRole('button', { name: '导入 1 条对话' }).click();
  await expect(page.getByText('已在项目 Connector 执行 的会话 已有对话 1 中打开')).toBeVisible();
  await expect(page.locator('.breadcrumbs strong')).toHaveText('已有对话 1');
});

test('WSL Claude confirms terminal exit and clears a draft only after an accepted submission', async ({ page, ui }) => {
  const terminateExternal = 'a'.repeat(64);
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const session = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code', archivedAt: null,
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', claudeTerminal: { status: 'idle' } };
  ui.sessions.set(session.id, session);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  const requests = [];
  const submissions = [];
  let acceptSubmission = false;
  await page.route('**/api/sessions/old-session/turns', route => {
    submissions.push(route.request().postDataJSON());
    if (acceptSubmission) return route.fulfill({ status: 202, json: { turnId: 'accepted-turn' } });
    return route.fulfill({ status: 409, json: { error: '本机终端正在使用这个会话', code: 'SESSION_ACTIVE' } });
  });
  await page.route('**/api/sessions/old-session/claude-reattach', route => {
    requests.push(route.request().postDataJSON());
    session.claudeTerminal = { status: 'idle' };
    return route.fulfill({ json: { claudeTerminal: session.claudeTerminal } });
  });
  await page.goto('/sessions/old-session');
  const copyResume = button(page, '复制终端恢复命令');
  await expect(copyResume).toBeEnabled();
  await ui.editor.fill('保留草稿');
  const blocked = page.waitForResponse(response => response.url().endsWith('/old-session/turns') && response.status() === 409);
  await button(page, '发送任务').click();
  await blocked;
  await expect(ui.editor).toBeEnabled();
  await expect(ui.editor).toHaveValue('保留草稿');
  session.claudeTerminal = { status: 'occupied', terminateExternal };
  await page.reload();
  await expect(page.getByText('本机终端正在使用这个会话', { exact: true })).toBeVisible();
  await expect(copyResume).toBeEnabled();
  await expect(button(page, '发送任务')).toBeDisabled();
  await expect(ui.editor).toHaveValue('保留草稿');
  expect(requests).toEqual([]);
  session.status = 'running';
  await page.reload();
  await expect(page.getByText('会话运行中，暂时无法接回网页')).toBeVisible();
  await expect(button(page, '结束本机 Claude 进程并接回网页')).toHaveCount(0);
  await expect(button(page, '追加消息')).toBeDisabled();
  session.status = 'completed';
  await page.reload();
  page.once('dialog', dialog => dialog.dismiss());
  await button(page, '结束本机 Claude 进程并接回网页').click();
  await expect(button(page, '发送任务')).toBeDisabled();
  expect(requests).toEqual([]);
  page.once('dialog', dialog => dialog.accept());
  await button(page, '结束本机 Claude 进程并接回网页').click();
  await expect(button(page, '发送任务')).toBeEnabled();
  await expect(ui.editor).toHaveValue('保留草稿');
  expect(requests).toEqual([{ terminateExternal }]);
  expect(submissions).toHaveLength(1);
  acceptSubmission = true;
  await button(page, '发送任务').click();
  await expect(ui.editor).toHaveValue('');
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
});

test('WSL Claude pagination loads older history after empty SSE and refreshes it on revision changes', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const turn = (id, prompt, startedAt) => ({ id, prompt, images: [], items: [], status: 'completed', startedAt });
  const session = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code',
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', claudeTerminal: { status: 'idle' },
    turns: [turn('recent', '最近消息', '2026-01-02T00:00:00Z')], historyNextCursor: 'before:recent', historyRevision: '1'.repeat(64) };
  ui.sessions.set(session.id, session);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  await page.addInitScript(empty => {
    window.EventSource = class {
      constructor() {
        window.emitTestSession = message => this.onmessage?.({ data: JSON.stringify(message) });
        queueMicrotask(() => window.emitTestSession({ type: 'snapshot', session: empty }));
      }
      close() {}
    };
  }, { ...session, turns: [], historyNextCursor: null, historyRevision: undefined });
  let revised = false;
  const request = { id: 'older-question', questions: [{ title: '选择环境' }], status: 'queued', deliveryStatus: 'queued',
    answers: ['测试环境'], createdAt: '2026-01-01T00:00:00Z' };
  await page.route('**/api/sessions/old-session/turns?cursor=*', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    const earliest = turn('earliest', '尚未加载的历史', '2025-12-31T00:00:00Z');
    if (cursor === 'before:older') return route.fulfill({ json: { nextCursor: null, turns: [earliest] } });
    const older = { ...turn('older', '更早消息', '2026-01-01T00:00:00Z'),
      nativeTurnId: 'older-native', additionalUserInputs: ['改用测试模式'],
      additionalUserInputPositions: [revised ? { beforeItemIndex: 1, itemId: 'steer-native' } : { beforeItemIndex: 2 }],
      items: [{ id: 'progress', type: 'agent_message', text: '已检查环境' },
        { id: 'result', type: 'agent_message', text: '已完成检查' }],
      userInputRequests: [revised ? { ...request, status: 'answered', deliveryStatus: 'accepted' } : request] };
    return route.fulfill({ json: { nextCursor: revised ? null : 'before:older', turns: revised ? [earliest, older, {
      ...turn('notice', '迟到的后台任务通知', '2026-01-01T12:00:00Z'), turnOrigin: 'task_notification',
      taskNotification: { reporting: 'incomplete', summary: '后台任务已完成', report: '任务详细报告' },
      items: [{ id: 'partial-reply', type: 'agent_message', text: '正在查看报告' }],
    }] : [older] } });
  });
  await page.goto('/sessions/old-session');
  await expect(page.getByText('最近消息')).toBeVisible();
  await button(page, '加载更早消息').click();
  await expect(page.getByText('更早消息', { exact: true })).toBeVisible();
  await expect(page.getByText('最近消息')).toBeVisible();
  await expect(page.getByRole('region', { name: 'CoCell 的问题' })).toContainText('回答已收到');
  const ordered = page.getByText('已检查环境', { exact: true })
    .or(page.getByText('改用测试模式', { exact: true })).or(page.getByText('已完成检查', { exact: true }));
  await expect(ordered).toHaveText(['已检查环境', '已完成检查', '改用测试模式']);
  revised = true;
  await page.evaluate(value => window.emitTestSession({ type: 'state', session: value }),
    { ...session, historyRevision: '2'.repeat(64) });
  await expect(page.getByRole('region', { name: 'CoCell 的问题' })).toContainText('已回答');
  await expect(ordered).toHaveText(['已检查环境', '改用测试模式', '已完成检查']);
  await expect(page.getByText('迟到的后台任务通知')).toBeVisible();
  await expect(page.getByText('摘要：后台任务已完成')).toBeVisible();
  await expect(page.getByText('任务详细报告')).toBeHidden();
  await page.getByText('任务报告', { exact: true }).click();
  await expect(page.getByText('任务详细报告')).toBeVisible();
  await expect(page.getByText('正在查看报告')).toBeVisible();
  await expect(page.getByText('汇报未完成')).toBeVisible();
  await expect(button(page, '加载更早消息')).toBeVisible();
  await expect(page.getByText('尚未加载的历史')).toHaveCount(0);
  await button(page, '加载更早消息').click();
  await expect(page.getByText('尚未加载的历史')).toBeVisible();
  await expect(button(page, '加载更早消息')).toHaveCount(0);
});

test('WSL Claude SSE catches up missing pages and finishes a displaced running turn', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const turn = (id, prompt, second) => ({ id, prompt, images: [], items: [], status: 'completed',
    startedAt: `2026-01-01T00:00:0${second}Z` });
  const running = { ...turn('one', '正在运行的消息', 1), status: 'running' };
  const middle = turn('three', '断线期间的消息', 3), latest = turn('four', '最新消息', 4);
  const session = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code',
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', claudeTerminal: { status: 'idle' },
    turns: [running, turn('two', '旧消息', 2)], historyNextCursor: 'before:one' };
  ui.sessions.set(session.id, session);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  await page.route('**/api/sessions/old-session/events', route => route.fulfill({ contentType: 'text/event-stream', body:
    `data: ${JSON.stringify({ type: 'snapshot', session })}\n\ndata: ${JSON.stringify({ type: 'state', session: {
      ...session, turns: [latest], historyNextCursor: 'before:four' } })}\n\n` }));
  const cursors = [];
  await page.route('**/api/sessions/old-session/turns?cursor=*', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    return route.fulfill({ json: cursor === 'before:four'
      ? { turns: [turn('two', '旧消息', 2), middle], nextCursor: 'before:two' }
      : { turns: [{ ...running, status: 'completed' }], nextCursor: null } });
  });
  await page.goto('/sessions/old-session');
  await expect(page.getByText('断线期间的消息')).toBeVisible();
  await expect(page.getByText('最新消息')).toBeVisible();
  await expect(page.locator('.working-indicator')).toHaveCount(0);
  expect(cursors.slice(0, 2)).toEqual(['before:four', 'before:two']);
});

test('WSL Claude catches up when HTTP history arrives after an empty SSE snapshot', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const turn = (id, prompt, second) => ({ id, prompt, images: [], items: [], status: 'completed',
    startedAt: `2026-01-01T00:00:0${second}Z` });
  const session = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code',
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', turns: [turn('one', '初次历史', 1)], historyNextCursor: null };
  ui.sessions.set(session.id, session);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  await page.addInitScript(empty => {
    window.EventSource = class {
      constructor() {
        window.emitTestSession = message => this.onmessage?.({ data: JSON.stringify(message) });
        queueMicrotask(() => window.emitTestSession({ type: 'snapshot', session: empty }));
      }
      close() {}
    };
  }, { ...session, turns: [], historyNextCursor: null });
  await page.route('**/api/sessions/old-session/turns?cursor=*', route => route.fulfill({ json: {
    turns: [turn('one', '初次历史', 1), turn('two', '中间历史', 2)], nextCursor: null,
  } }));
  await page.goto('/sessions/old-session');
  await expect(page.getByText('初次历史')).toBeVisible();
  await page.evaluate(value => window.emitTestSession({ type: 'state', session: value }),
    { ...session, turns: [turn('three', '新首页', 3)], historyNextCursor: 'before:three' });
  await expect(page.getByText('中间历史')).toBeVisible();
  await expect(page.getByText('新首页')).toBeVisible();
});

test('WSL Claude keeps an empty new binding when initial HTTP history returns from the old thread', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const initial = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code',
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', claudeTerminal: { status: 'unknown' },
    turns: [], historyNextCursor: null };
  const rebound = { ...initial, threadId: '00000000-0000-4000-8000-000000000002',
    claudeTerminal: { status: 'occupied', terminateExternal: 'a'.repeat(64) } };
  ui.sessions.set(initial.id, initial);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  await page.addInitScript(session => {
    window.EventSource = class {
      constructor() {
        window.emitTestSession = message => this.onmessage?.({ data: JSON.stringify(message) });
        queueMicrotask(() => window.emitTestSession({ type: 'snapshot', session }));
      }
      close() {}
    };
  }, initial);
  let markStarted, releaseHistory;
  const started = new Promise(resolve => { markStarted = resolve; });
  const blocked = new Promise(resolve => { releaseHistory = resolve; });
  await page.route('**/api/sessions/old-session', async route => {
    markStarted();
    await blocked;
    return route.fulfill({ json: { ...initial, turns: [{ id: 'old-turn', prompt: '旧线程的历史消息', images: [], items: [],
      status: 'completed', startedAt: '2026-01-01T00:00:00Z' }], historyNextCursor: 'before:old-turn' } });
  });

  await page.goto('/sessions/old-session');
  await started;
  await expect(page.getByText('无法确认 Claude 终端占用状态', { exact: true })).toBeVisible();
  const loading = page.getByText('正在加载历史消息…', { exact: true });
  await expect(loading).toBeVisible();
  await page.evaluate(session => window.emitTestSession({ type: 'state', session }), rebound);
  const newThread = page.getByText('本机终端正在使用这个会话', { exact: true });
  await expect(newThread).toBeVisible();
  releaseHistory();
  await expect(loading).toHaveCount(0);
  await expect(page.getByText('旧线程的历史消息', { exact: true })).toHaveCount(0);
  await expect(newThread).toBeVisible();
  await expect(button(page, '加载更早消息')).toHaveCount(0);
});

test('WSL Claude keeps a failed SSE gap reachable while an older request finishes', async ({ page, ui }) => {
  const project = { ...ui.projects.get('other'), id: 'registered', executionMode: 'local', hostExecution: 'connector',
    runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example', sandbox: undefined,
    hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['claude-code'] } };
  ui.projects.set(project.id, project);
  const turn = (id, prompt, second) => ({ id, prompt, images: [], items: [], status: 'completed',
    startedAt: `2026-01-01T00:00:0${second}Z` });
  const partial = { ...turn('one', '原有历史', 1), items: [
    { id: '00000000-0000-4000-8000-000000000003-0', type: 'agent_message', text: '已显示的正文' },
  ] };
  const complete = { ...partial, items: [...partial.items,
    { id: '00000000-0000-4000-8000-000000000004-0', type: 'agent_message', text: '后来写入的正文' },
  ] };
  const session = { ...ui.sessions.get('old-session'), projectId: project.id, agentKind: 'claude-code',
    settings: { ...ui.sessions.get('old-session').settings, executionMode: 'local', workingDirectory: project.workingDirectory },
    threadId: '00000000-0000-4000-8000-000000000001', turns: [partial], historyNextCursor: 'before:one' };
  ui.sessions.set(session.id, session);
  await page.route('**/api/projects/registered/open', route => route.fulfill({ json: project }));
  await page.addInitScript(initial => {
    window.EventSource = class {
      constructor() {
        window.emitTestSession = message => this.onmessage?.({ data: JSON.stringify(message) });
        queueMicrotask(() => window.emitTestSession({ type: 'snapshot', session: initial }));
      }
      close() {}
    };
  }, session);
  let releaseOlder;
  const olderBlocked = new Promise(resolve => { releaseOlder = resolve; });
  const cursors = [];
  let gapCalls = 0;
  let manualGap = false;
  await page.route('**/api/sessions/old-session/turns?cursor=*', async route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    if (cursor === 'before:one') {
      await olderBlocked;
      return route.fulfill({ json: { turns: [turn('zero', '更早历史', 0)], nextCursor: null } });
    }
    gapCalls++;
    if (!manualGap) return route.fulfill({ status: 503, json: { error: '暂时不可用' } });
    return route.fulfill({ json: { turns: [complete, turn('two', '缺失历史', 2)], nextCursor: null } });
  });
  await page.goto('/sessions/old-session');
  await expect(page.getByText('原有历史')).toBeVisible();
  await button(page, '加载更早消息').click();
  await expect.poll(() => cursors.includes('before:one')).toBe(true);
  await page.evaluate(value => window.emitTestSession({ type: 'state', session: value }),
    { ...session, turns: [turn('three', '最新历史', 3)], historyNextCursor: 'before:three' });
  await expect.poll(() => gapCalls).toBe(1);
  releaseOlder();
  await expect(page.getByText('更早历史')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '历史追赶失败，请刷新页面重试' })).toBeVisible();
  manualGap = true;
  await button(page, '加载更早消息').click();
  await expect(page.getByText('缺失历史')).toBeVisible();
  await expect(page.getByText('已显示的正文', { exact: true })).toBeVisible();
  await expect(page.getByText('后来写入的正文', { exact: true })).toBeVisible();
  expect(cursors).toEqual(['before:one', 'before:three', 'before:three', 'before:three', 'before:three']);
});

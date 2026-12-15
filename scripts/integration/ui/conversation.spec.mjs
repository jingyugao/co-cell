import { test, expect } from './fixture.mjs';

const coordinatorPrompt = `你是本项目的协调者，负责理解我的目标、拆解和分派任务、跟踪进度，并向我汇报结果、阻塞和需要我决定的事项。

具体编码、调试和验证交给 Codex worker；你只负责协调、进度记录和交接，不要亲自完成这些执行工作。

收到任务后：
1. 先了解项目当前状态、已有会话和进行中的工作，接续现有任务，避免重复派单。
2. 给 worker 明确任务目标、修改范围和验收标准。
3. 跟踪执行结果，不要只转发消息；确认结果后再向我汇报。
4. 在完成、遇到阻塞、需要我决定或达到关键里程碑时主动汇报。
5. 如果已有项目协调者，不要擅自接任或重复安排工作。

汇报时按“当前结果、正在进行、阻塞或等待、下一步”组织，保持简洁。

如果我还没有给出具体任务，只询问我需要协调什么；不要检查环境、派单或开始其他工作。`;

for (const kind of ['Sandbox', 'WSL', 'Feishu Sandbox']) {
  test(`a new ${kind} conversation offers one task coordinator and fills the draft without sending`, async ({ page, ui }) => {
    const project = ui.projects.get('other');
    if (kind === 'WSL') Object.assign(project, {
      executionMode: 'local', runtimeType: 'wsl', hostExecution: 'connector', sandbox: undefined,
      runtimeId: 'host-1', workspaceId: 'workspace-1', workingDirectory: '/src/example',
      hostRuntime: { id: 'host-1', name: '开发机', status: 'online', engines: ['codex'] },
    });
    if (kind === 'Feishu Sandbox') Object.assign(project, {
      type: 2, requirementUrl: 'https://example.test/requirement/42',
    });

    await page.goto('/projects/other');
    await expect(ui.editor).toBeEditable();
    await expect(ui.editor).toHaveValue('');
    const suggestions = page.locator('.suggestions');
    const coordinator = suggestions.getByRole('button', { name: /^任务协调者/ });
    await expect(coordinator).toHaveCount(1);
    await expect(coordinator.getByText('拆解和分派任务，跟踪进度，汇报结果与阻塞。', { exact: true })).toBeVisible();
    await expect(suggestions.getByText('项目协调者', { exact: true })).toHaveCount(0);
    await expect(suggestions.getByText('检查运行环境', { exact: true })).toHaveCount(0);
    await expect(suggestions.getByRole('button', { name: /^阅读需求并产出技术方案/ })).toHaveCount(kind === 'Feishu Sandbox' ? 1 : 0);

    await coordinator.click();
    await expect(ui.editor).toHaveValue(coordinatorPrompt);
    await expect(page).toHaveURL(/\/projects\/other$/);
    expect(ui.calls.filter(({ method, path }) => method === 'POST' && path.startsWith('/api/sessions'))).toEqual([]);
  });
}

test('typing updates the draft without rerendering conversation history', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.turns = [{ id: 'rendered-turn', prompt: '已有任务', images: [], status: 'completed',
    startedAt: session.createdAt, completedAt: session.createdAt,
    items: [{ id: 'rendered-reply', type: 'agent_message', text: '已有的 **Markdown** 回复' }] }];
  await page.addInitScript(() => { window.__conversationHistoryRenders = 0; });
  await page.route('**/fe/features/chat/ConversationHistory.tsx', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const instrumented = source.replace(/function ConversationHistory\([^)]*\) \{/, match =>
      `${match}\nglobalThis.__conversationHistoryRenders++;`);
    expect(instrumented).not.toBe(source);
    await route.fulfill({ response, body: instrumented });
  });
  await page.goto('/sessions/old-session');
  await expect(page.locator('.agent-message')).toContainText('已有的');
  await expect(page.locator('.agent-message strong')).toHaveText('Markdown');
  await expect.poll(() => ui.count('GET', '/api/sessions/old-session/subagents')).toBe(1);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const initialRenders = await page.evaluate(() => window.__conversationHistoryRenders);
  expect(initialRenders).toBeGreaterThan(0);
  await ui.editor.pressSequentially('输入不会刷新历史', { delay: 20 });
  await expect(ui.editor).toHaveValue('输入不会刷新历史');
  expect(await page.evaluate(() => window.__conversationHistoryRenders)).toBe(initialRenders);
  await page.reload();
  await expect(ui.editor).toHaveValue('输入不会刷新历史');
});

test('subagent read failures retry after readiness and clear the warning on success', async ({ page, ui }) => {
  ui.complete('paused');
  let reads = 0;
  await page.route('**/api/sessions/old-session/subagents', async route => {
    reads++;
    await route.fulfill(reads === 1 ? { status: 503, json: { error: 'Sandbox 正忙，请稍后重试' } } : { json: [] });
  });
  // Start observing the transient warning before the full-page load can outlast
  // the retry interval (for example, on a cold Vite dependency cache).
  await page.goto('/sessions/old-session', { waitUntil: 'domcontentloaded' });
  const warning = page.getByText('子代理对话暂时无法加载，正在自动重试。', { exact: true });
  await expect(warning).toBeVisible();
  await expect.poll(() => reads).toBe(2);
  await expect(warning).toHaveCount(0);
});

test('a session without a native thread does not request subagent history', async ({ page, ui }) => {
  ui.complete('paused');
  ui.sessions.get('old-session').threadId = null;
  await page.goto('/sessions/old-session');
  await expect(page.getByText('历史任务内容', { exact: true })).toBeVisible();
  expect(ui.count('GET', '/api/sessions/old-session/subagents')).toBe(0);
});

test('first message stays in one frame when native acceptance precedes its stream event', async ({ page, ui }) => {
  ui.complete('paused');
  const session = ui.sessions.get('old-session');
  const pending = { id: 'web-turn', prompt: 'hello', images: [], items: [], status: 'running',
    codexAccepted: false, startedAt: session.createdAt };
  const accepted = { ...pending, nativeTurnId: 'native-turn', codexAccepted: true };
  const answer = { id: 'answer', type: 'agent_message', text: 'Hello! How can I help?' };
  const completed = { ...accepted, status: 'completed', completedAt: session.createdAt };
  session.status = 'completed';
  session.turns = [{ ...completed, items: [answer] }];
  let opened = false;
  await page.route('**/api/sessions/old-session/events', async route => {
    const messages = opened ? [{ type: 'snapshot', session }] : [
      { type: 'snapshot', session: { ...session, status: 'running', turns: [pending] } },
      { type: 'state', session: { ...session, status: 'running', turns: [accepted] } },
      { type: 'sdk', turnId: pending.id, event: { type: 'turn.started', turn_id: accepted.nativeTurnId } },
      { type: 'sdk', turnId: pending.id, event: { type: 'item.completed', item: answer } },
      { type: 'sdk', turnId: pending.id, event: { type: 'turn.completed' } },
      { type: 'state', session: { ...session, turns: [completed] } },
    ];
    opened = true;
    await route.fulfill({ contentType: 'text/event-stream', body: messages.map(message => `data: ${JSON.stringify(message)}\n\n`).join('') });
  });
  await page.goto('/sessions/old-session');
  await expect(page.getByText(answer.text, { exact: true })).toBeVisible();
  await expect(page.locator('.turn-list > .turn')).toHaveCount(1);
  await expect(page.locator('.user-message > p')).toHaveText('hello');
  await expect(page.locator('.assistant-header')).toContainText('已完成');
  await page.reload();
  await expect(page.getByText(answer.text, { exact: true })).toBeVisible();
  await expect(page.locator('.turn-list > .turn')).toHaveCount(1);
});

test('Claude Code selection persists on creation and uses the session HTTP path', async ({ page, ui }) => {
  await ui.complete('paused');
  const project = ui.projects.get('paused');
  let createdInput;
  await page.route('**/api/config**', route => route.fulfill({ json: {
    defaults: { executionMode: 'sandbox', workingDirectory: project.workingDirectory, model: 'codex-model',
      modelReasoningEffort: 'medium', sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true },
    sandbox: { provider: 'cellbox', enabled: true, image: 'default', workingDirectory: project.workingDirectory },
    codexVersion: 'fixture',
    claudeDefaults: { model: 'claude-fixture', modelEntryId: 'claude-a' },
    claudeModelOptions: [
      { id: 'claude-a', model: 'claude-fixture', channelId: 'a', channelName: '渠道 A', label: 'claude-fixture（渠道 A）' },
      { id: 'claude-b', model: 'claude-fixture', channelId: 'b', channelName: '渠道 B', label: 'claude-fixture（渠道 B）' },
    ],
    approvalPolicy: 'never', auth: 'api-key',
    capabilities: { interactiveApprovals: false, tokenDeltas: false, nativeWebSocket: true, claudeCode: true },
  } }));
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    createdInput = route.request().postDataJSON();
    const now = new Date().toISOString();
    const created = { id: 'claude-session', projectId: 'paused', title: 'Claude 测试', agentKind: createdInput.agentKind,
      threadId: null, status: 'idle', settings: createdInput.settings, turns: [], archivedAt: null,
      startedAt: now, createdAt: now, updatedAt: now };
    ui.sessions.set(created.id, created);
    await route.fulfill({ status: 201, json: created });
  });
  await page.goto('/projects/paused');
  const agent = page.getByRole('combobox', { name: '执行引擎', exact: true });
  await agent.selectOption('claude-code');
  const picker = page.getByRole('button', { name: /^配置模型/ });
  await expect(picker).toHaveAccessibleName('配置模型，当前 claude-fixture，渠道 A，默认');
  await picker.click();
  const dialog = page.getByRole('dialog', { name: '配置' });
  const effort = dialog.getByLabel('推理强度');
  await expect(effort.locator('option')).toHaveText(['默认', 'Low', 'Medium', 'High', 'Extra High', 'Max']);
  await effort.selectOption('xhigh');
  await expect(dialog.getByLabel('速度')).toHaveCount(0);
  await dialog.getByLabel('模型').selectOption('claude-b');
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(picker).toHaveAccessibleName('配置模型，当前 claude-fixture，渠道 B，Extra High');
  const permission = page.getByRole('combobox', { name: '权限模式' });
  await ui.openConversationSettings();
  await expect(permission).toHaveValue('default');
  await expect(permission.locator('option')).toHaveText(['沿用默认', '手动审批', '自动接受文件编辑', '计划模式', '跳过权限审批']);
  await permission.selectOption('acceptEdits');
  await page.getByRole('button', { name: '保存设置' }).click();
  await agent.selectOption('codex');
  await expect(page.getByRole('button', { name: /^配置模型/ })).toHaveAccessibleName(/当前 codex-model/);
  await ui.openConversationSettings();
  await expect(permission).toHaveValue('default');
  await expect(permission.locator('option')).toHaveText(['沿用默认', '只读', '工作区可写', '沙箱内完全访问']);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await agent.selectOption('claude-code');
  await expect(picker).toHaveAccessibleName('配置模型，当前 claude-fixture，渠道 B，Extra High');
  await ui.editor.fill('检查项目结构');
  await ui.send.click();
  await expect.poll(() => createdInput?.agentKind).toBe('claude-code');
  expect(createdInput.settings.model).toBe('claude-fixture');
  expect(createdInput.settings.modelEntryId).toBe('claude-b');
  expect(createdInput.settings.claudeEffort).toBe('xhigh');
  expect(createdInput.settings.permissionMode).toBe('acceptEdits');
  await expect.poll(() => ui.submissions.length).toBe(1);
  expect(ui.submissions[0]).toMatchObject({ prompt: '检查项目结构', images: [] });
  expect(ui.submissions[0].clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
  await expect(agent).toBeDisabled();
  await page.reload();
  await expect(page.getByRole('combobox', { name: '执行引擎', exact: true })).toHaveValue('claude-code');
  await expect(page.getByRole('button', { name: /^配置模型/ })).toHaveAccessibleName('配置模型，当前 claude-fixture，渠道 B，Extra High');
});

test('Claude Code retry after an uncertain response keeps the same submission ID across reload', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  const attempts = [];
  await page.route('**/api/config**', route => route.fulfill({ json: {
    defaults: session.settings,
    sandbox: { provider: 'cellbox', enabled: true, image: 'default', workingDirectory: session.settings.workingDirectory },
    codexVersion: 'fixture', claudeDefaults: { model: session.settings.model, modelEntryId: 'claude-a' }, claudeModelOptions: [], approvalPolicy: 'never', auth: 'api-key',
    capabilities: { interactiveApprovals: false, tokenDeltas: false, nativeWebSocket: true, claudeCode: true },
  } }));
  await page.route('**/api/sessions/old-session/turns', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) await route.abort('connectionreset');
    else await route.fulfill({ status: 202, json: { turnId: attempts[1].clientRequestId } });
  });
  await page.goto('/sessions/old-session');
  await ui.editor.fill('运行一次检查');
  await ui.send.click();
  await expect.poll(() => attempts.length).toBe(1);
  await expect(page.getByText('发送未确认', { exact: true })).toBeVisible();
  await page.reload();
  await expect(ui.editor).toHaveValue('运行一次检查');
  await ui.send.click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1].clientRequestId).toBe(attempts[0].clientRequestId);
});

test('an idle Claude session can change its selected channel', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  session.settings.model = 'claude-sonnet';
  session.settings.modelEntryId = 'claude-a';
  let patch;
  let claudePermissionModes = true;
  await page.route('**/api/config**', route => route.fulfill({ json: {
    defaults: session.settings,
    sandbox: { provider: 'cellbox', enabled: true, image: 'default', workingDirectory: session.settings.workingDirectory },
    codexVersion: 'fixture', claudeDefaults: { model: 'claude-sonnet', modelEntryId: 'claude-a' },
    claudeModelOptions: [
      { id: 'claude-a', model: 'claude-sonnet', channelId: 'a', channelName: '渠道 A', label: 'claude-sonnet（渠道 A）' },
      { id: 'claude-b', model: 'claude-sonnet', channelId: 'b', channelName: '渠道 B', label: 'claude-sonnet（渠道 B）' },
    ], approvalPolicy: 'never', auth: 'api-key',
    capabilities: { interactiveApprovals: false, tokenDeltas: false, nativeWebSocket: true, claudeCode: true, claudePermissionModes },
  } }));
  await page.route('**/api/sessions/old-session', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    patch = route.request().postDataJSON();
    session.settings = { ...session.settings, ...patch.settings };
    await route.fulfill({ json: session });
  });
  await page.goto('/sessions/old-session');
  const picker = page.getByRole('button', { name: /^配置模型/ });
  await picker.click();
  const dialog = page.getByRole('dialog', { name: '配置' });
  await dialog.getByLabel('模型').selectOption('claude-b');
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect.poll(() => patch?.settings).toEqual({ model: 'claude-sonnet', modelEntryId: 'claude-b' });
  await expect(picker).toHaveAccessibleName('配置模型，当前 claude-sonnet，渠道 B，默认');
  await picker.click();
  await dialog.getByLabel('推理强度').selectOption('low');
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect.poll(() => patch?.settings).toEqual({ claudeEffort: 'low' });
  await expect(picker).toHaveAccessibleName('配置模型，当前 claude-sonnet，渠道 B，Low');
  await picker.click();
  await dialog.getByRole('button', { name: '恢复默认' }).click();
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect.poll(() => patch?.settings).toEqual({ model: 'claude-sonnet', modelEntryId: 'claude-a', claudeEffort: 'default' });

  const permission = page.getByRole('combobox', { name: '权限模式' });
  await ui.openConversationSettings();
  await permission.selectOption('manual');
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(() => patch?.settings).toEqual({ permissionMode: 'manual' });
  await expect(permission).toHaveCount(0);

  claudePermissionModes = false;
  await page.reload();
  await expect(page.getByRole('button', { name: /^配置模型/ })).toBeEnabled();
  await ui.openConversationSettings();
  await expect(permission).toHaveValue('manual');
  await expect(permission.locator('option[value="manual"]')).toHaveJSProperty('disabled', true);
  await permission.selectOption('default');
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(() => patch?.settings).toEqual({ permissionMode: 'default' });
});

test('Claude Code session requests Codex subagent history and shows a zero count for an empty result', async ({ page, ui }) => {
  await ui.complete('paused');
  ui.sessions.get('old-session').agentKind = 'claude-code';
  await page.goto('/sessions/old-session');
  await expect(page.getByText('历史任务内容', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^子代理\s*0$/ })).toBeVisible();
  expect(ui.count('GET', '/api/sessions/old-session/subagents')).toBe(1);
});

for (const agentKind of ['codex', 'claude-code']) {
  test(`imported WSL ${agentKind} displays its runtime default and saves only the session model`, async ({ page, ui }) => {
    const project = ui.projects.get('paused');
    Object.assign(project, { executionMode: 'local', sandbox: undefined, hostExecution: 'connector',
      runtimeType: 'wsl', runtimeId: 'host-1', workspaceId: 'workspace-1',
      hostRuntime: { status: 'online', engines: ['codex', 'claude-code'] } });
    const session = ui.sessions.get('old-session');
    const defaults = { model: 'WSL 默认', modelEntryId: 'host-connector' };
    session.agentKind = agentKind;
    session.settings = { ...session.settings, ...defaults, executionMode: 'local', workingDirectory: project.workingDirectory };
    const codex = { id: 'codex-choice', model: 'codex-runtime-model', channelId: 'native-codex', channelName: 'Codex App Server', label: 'codex-runtime-model' };
    const claude = { id: 'claude-choice', model: 'claude-channel-model', channelId: 'channel', channelName: '渠道 A', label: 'claude-channel-model（渠道 A）' };
    const choice = agentKind === 'codex' ? codex : claude;
    const runtimeDefault = `${agentKind}-runtime-default`;
    const option = { id: defaults.modelEntryId, model: runtimeDefault, label: `WSL 默认（${runtimeDefault}）` };
    await page.route('**/api/config**', route => route.fulfill({ json: {
      defaults: { ...session.settings, ...defaults }, claudeDefaults: defaults,
      modelOptions: [option, codex], claudeModelOptions: [option, claude],
      capabilities: { codex: true, claudeCode: true, nativeWebSocket: false },
    } }));
    let patch;
    await page.route('**/api/sessions/old-session', async route => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patch = route.request().postDataJSON();
      session.settings = { ...session.settings, ...patch.settings,
        ...(patch.settings.modelEntryId === defaults.modelEntryId ? defaults : {}) };
      await route.fulfill({ json: session });
    });
    await page.goto('/sessions/old-session');
    const picker = page.getByRole('button', { name: /^配置模型/ });
    await expect(picker).toHaveAccessibleName(new RegExp(`当前 ${runtimeDefault}`));
    await picker.click();
    const dialog = page.getByRole('dialog', { name: '配置' });
    await expect(dialog.getByLabel('模型').locator('option')).toHaveCount(2);
    await dialog.getByLabel('模型').selectOption(choice.id);
    await dialog.getByRole('button', { name: '完成' }).click();
    await expect.poll(() => patch?.settings).toEqual({ model: choice.model, modelEntryId: choice.id });
    await page.reload();
    await expect(picker).toHaveAccessibleName(new RegExp(`当前 ${choice.model}`));
    await picker.click();
    await dialog.getByRole('button', { name: '恢复默认' }).click();
    await dialog.getByRole('button', { name: '完成' }).click();
    await expect.poll(() => patch?.settings).toEqual(defaults);
    await expect(picker).toHaveAccessibleName(new RegExp(`当前 ${runtimeDefault}`));
    expect(ui.submissions).toHaveLength(0);
  });
}

test('Claude host-owned running turns do not display Codex receipt warnings', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  session.status = 'running';
  session.turns = [{ id: 'claude-running', prompt: '执行任务', images: [], items: [],
    status: 'running', startedAt: session.createdAt }];
  await page.goto('/sessions/old-session');
  await expect(page.getByText('执行任务', { exact: true })).toBeVisible();
  await expect(page.locator('.turn-context-status')).toHaveCount(0);
  await expect(page.locator('.assistant-header')).toContainText('正在处理你的任务');
});

test('a Claude question renders at its saved position instead of after later work', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  session.status = 'completed';
  const request = { id: 'permission-1', questions: [{ title: 'Run this command?', options: ['Yes', 'No'] }],
    status: 'answered', answer: 'Yes', createdAt: session.createdAt, beforeItemIndex: 1, blocking: true };
  session.turns = [{ id: 'question-position', prompt: '按顺序执行', images: [], status: 'completed',
    startedAt: session.createdAt, completedAt: session.createdAt,
    items: [{ id: 'before', type: 'agent_message', text: '问题之前' }, { id: 'after', type: 'agent_message', text: '问题之后' }],
    userInputRequests: [request] }];
  await page.goto('/sessions/old-session');
  await expect(page.locator('.turn-items .agent-message, .turn-items .user-input-card'))
    .toHaveText([/问题之前/, /已回答Run this command\?Yes/, /问题之后/]);
  await expect(page.locator('.user-input-answer')).toBeHidden();
  await page.getByText('Run this command?', { exact: true }).click();
  await expect(page.locator('.user-input-answer')).toHaveText('Yes');
});

test('a queued Claude answer stays visible while delivery status changes', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  const request = { id: 'question-1', questions: [{ title: 'Which database?', options: ['Postgres', 'Redis'] }],
    status: 'queued', deliveryStatus: 'queued', answers: ['Redis'], createdAt: session.createdAt };
  session.turns = [{ id: 'question-turn', prompt: '选择数据库', images: [], status: 'completed',
    startedAt: session.createdAt, items: [], userInputRequests: [request] }];
  await page.goto('/sessions/old-session');
  const card = page.getByRole('region', { name: 'CoCell 的问题' });
  await expect(card).toContainText('回答已收到');
  await expect(card).toContainText('Redis');
  await expect(card.getByRole('button', { name: '发送回答' })).toHaveCount(0);
  request.deliveryStatus = 'unknown';
  await page.reload();
  await expect(card).toContainText('答案接收状态待确认');
  await expect(card).toContainText('Redis');
  await expect(card.getByRole('button', { name: '发送回答' })).toHaveCount(0);
});

test('Claude tail opens at latest, pages only on top, and keeps reading position and folds', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  const turns = Array.from({ length: 53 }, (_, i) => ({ id: String(i), prompt: '问题 ' + i,
    startedAt: session.createdAt, images: [], status: 'completed', items: [] }));
  const latest = turns.at(-1);
  latest.status = 'running';
  latest.items = [
    { id: 'native-history-incomplete', type: 'agent_message', text: '[部分附件、子会话或压缩历史暂不支持显示]' },
    { id: 'file', type: 'file_change', status: 'completed', changes: [{ kind: 'add', path: 'test.ts' }] },
    { id: 'text', type: 'agent_message', text: '😀'.repeat(1201) },
  ];
  turns[51].turnOrigin = 'terminal';
  Object.assign(session, { agentKind: 'claude-code', turns: turns.slice(-20), hasMore: true,
    historyNextCursor: 'before:33', extraRunningTurns: [{ ...turns[0], status: 'running' }] });
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { window.pushStateFrame = session => this.onmessage({ data: JSON.stringify({ type: 'state', session }) }); }
      close() {}
    };
  });
  const cursors = [];
  await page.route('**/api/sessions/old-session/turns?cursor=*', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    if (cursors.length === 1) return route.fulfill({ status: 503, json: { error: '暂时不可用' } });
    const end = Number(cursor.slice(7)), start = Math.max(0, end - 20);
    return route.fulfill({ json: { turns: turns.slice(start, end), nextCursor: start ? 'before:' + start : null } });
  });
  await page.goto('/sessions/old-session');
  const area = page.locator('.conversation-scroll');
  const gap = () => area.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  const top = () => area.evaluate(el => { el.scrollTop = 0; });
  const ids = () => page.locator('.turn').evaluateAll(nodes => nodes.map(el => el.id.slice(5)));
  await expect(page.locator('.turn')).toHaveCount(20);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  expect(cursors).toEqual([]);
  await expect(page.getByText('完成状态未知')).toBeVisible();
  const note = page.getByText('Claude 历史显示说明');
  await expect(note).toHaveCount(1);
  await expect(page.locator('.agent-message')).toHaveCount(1);
  await expect(page.locator('.tool-card')).not.toHaveAttribute('open');
  await page.locator('.tool-card > summary').click();
  await buttonByName('展开全文').click();
  function buttonByName(name) { return page.getByRole('button', { name, exact: true }); }
  latest.items.shift();
  latest.status = 'completed';
  await page.evaluate(value => window.pushStateFrame(value), session);
  await expect(note).toHaveCount(1);
  await expect(page.locator('.tool-card')).toHaveAttribute('open', '');
  await expect(buttonByName('收起')).toBeVisible();
  await expect.poll(gap).toBeLessThanOrEqual(1);
  // Pause follow while reading, including while content below the viewport grows.
  await area.evaluate(el => { el.scrollTop = 350; });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  latest.items.push({ id: 'more', type: 'agent_message', text: '后续内容' });
  await page.evaluate(value => window.pushStateFrame(value), session);
  await expect(page.getByText('后续内容', { exact: true })).toBeVisible();
  await expect.poll(() => area.evaluate(el => el.scrollTop)).toBe(350);
  await top();
  const retry = buttonByName('加载失败，重试');
  await expect(retry).toBeVisible();
  const offset = () => page.locator('#turn-33').evaluate(el => el.getBoundingClientRect().top - el.closest('.conversation-scroll').getBoundingClientRect().top);
  const before = await offset();
  await retry.click();
  await expect(page.locator('.turn')).toHaveCount(40);
  await expect.poll(async () => Math.abs(await offset() - before)).toBeLessThanOrEqual(2);
  expect(cursors).toEqual(['before:33', 'before:33']);
  await top();
  await expect.poll(ids).toEqual(turns.map(turn => turn.id));
  expect(cursors).toEqual(['before:33', 'before:33', 'before:13']);
  await expect(page.locator('.history-pager')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.turn')).toHaveCount(20);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(page.locator('.tool-card')).toHaveAttribute('open', '');
  await expect(buttonByName('收起')).toBeVisible();
});

test('visible terminal activity reorders session summaries without a reload', async ({ page, ui, isMobile }) => {
  ui.sessions.get('old-session').projectId = 'other';
  const terminal = ui.sessions.get('second-session');
  Object.assign(terminal, { projectId: 'other', title: '终端会话', updatedAt: '2025-01-01T00:00:00.000Z' });
  await page.route('**/api/sessions/activity?*', route => route.fulfill({ json: [
    { sessionId: terminal.id, status: 'completed', hasPendingInput: false, updatedAt: '2026-02-01T00:00:00.000Z' },
  ] }));
  await page.goto('/projects/other');
  if (isMobile) await page.getByRole('button', { name: '打开导航' }).click();
  const rows = page.locator('.session-list [data-session-id]');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute('data-session-id', terminal.id);
});

test('notification folds remember user choices and keep failures and unfinished reports visible', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  const notice = { id: 'notice', turnOrigin: 'task_notification', prompt: '后台任务通知 · task1 · 已完成',
    images: [], status: 'completed', startedAt: session.createdAt,
    taskNotification: { reporting: 'completed', summary: '检查完成'.repeat(90), result: '检查结果', report: '检查报告' },
    items: [{ id: 'reply', type: 'agent_message', text: '后台回复' }] };
  session.turns = [notice,
    { ...notice, id: 'failed', prompt: '后台任务通知 · task2 · 失败' },
    { ...notice, id: 'pending', taskNotification: { ...notice.taskNotification, reporting: 'incomplete' } },
    { ...notice, id: 'error', status: 'failed', error: '执行异常' }];
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { window.pushStateFrame = session => this.onmessage({ data: JSON.stringify({ type: 'state', session }) }); }
      close() {}
    };
  });
  await page.goto('/sessions/old-session');
  const entry = page.locator('#turn-notice');
  const title = entry.locator('summary');
  await expect(title).toContainText('检查完成');
  await expect(title).toContainText('已完成');
  expect(await title.evaluate(el => el.offsetHeight)).toBeLessThan(40);
  expect(await title.locator('strong').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(page.locator('#turn-error .assistant-header')).toContainText('执行失败');
  for (const id of ['failed', 'pending', 'error']) {
    await expect(page.locator('#turn-' + id).getByText('检查报告')).toBeVisible();
    await expect(page.locator('#turn-' + id).locator('details')).toHaveCount(0);
  }
  for (const text of ['检查结果', '检查报告', '后台回复']) await expect(entry.getByText(text)).toBeHidden();
  await title.click();
  for (const text of ['检查结果', '检查报告', '后台回复']) await expect(entry.getByText(text)).toBeVisible();
  notice.taskNotification.report = '更新后的报告';
  await page.evaluate(state => window.pushStateFrame(state), session);
  await expect(entry.getByText('更新后的报告')).toBeVisible();
  await page.reload();
  await expect(entry.getByText('更新后的报告')).toBeVisible();
  await title.click();
  await page.reload();
  await expect(title).toBeVisible();
  await expect(entry.getByText('更新后的报告')).toBeHidden();
});

test('coordinator messages show their latest progress and leave actionable reports open', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  const progress = { sessionId: session.id, generation: 1, requestId: 'req1', activity: 'milestone',
    summary: '最新进展', blockers: [], reportedAt: session.createdAt };
  ui.projects.get('paused').coordinator = { coordinatorSessionId: session.id, generation: 1, latestProgress: progress };
  const turn = { id: 'coord', prompt: 'CoCell 项目 paused，当前协调者 Session old-session，代际 1，requestId req1。操作说明\n\nworker 汇报',
    startedAt: session.createdAt, images: [], status: 'completed', items: [{ id: 'reply', type: 'agent_message', text: '详细回复' }] };
  const recorded = { ...turn, id: 'recorded', prompt: 'worker 历史汇报', items: [
    { type: 'command_execution', id: 'report', status: 'completed', command: 'cocell project report paused --json',
      aggregated_output: JSON.stringify({ ...progress, requestId: 'older', summary: '历史里程碑' }) },
    { type: 'agent_message', id: 'long', text: '历史汇报'.repeat(400) + '汇报末尾' },
  ] };
  session.turns = [recorded, turn, { ...turn, id: 'normal', prompt: '普通问题' }];
  await page.goto('/sessions/old-session');
  const history = page.locator('#turn-recorded');
  const heading = history.locator('.notification-fold > summary');
  await expect(heading).toContainText('历史里程碑');
  await heading.click();
  await expect(history.getByText(/汇报末尾$/)).toBeVisible();
  const entry = page.locator('#turn-coord');
  await expect(entry.locator('summary')).toContainText('最新进展');
  await expect(entry.getByText('详细回复')).toBeHidden();
  await expect(page.locator('#turn-normal').getByText('详细回复')).toBeVisible();
  await entry.locator('summary').click();
  await expect(entry.getByText('详细回复')).toBeVisible();
  await entry.locator('summary').click();
  progress.activity = 'waiting_user';
  await page.reload();
  await expect(entry.getByText('详细回复')).toBeVisible();
  await expect(entry.locator('details')).toHaveCount(0);
});

test('central Codex async answer keeps the original question and draft across a rejected attempt', async ({ page, ui }) => {
  await ui.complete('paused');
  ui.projects.get('paused').centralRuntime = true;
  const session = ui.sessions.get('old-session');
  const question = { title: '报告覆盖多久？', options: ['一周', '一个月'] };
  const id = 'call_async_report';
  const source = { id: 'source-turn', prompt: '准备报告', images: [], status: 'completed', codexAccepted: true,
    startedAt: session.createdAt, items: [{ type: 'agent_message', id, text: '', delivery: 'async', questions: [question] }],
    userInputRequests: [{ id, questions: [question], status: 'pending', createdAt: session.createdAt }] };
  const later = { id: 'later-turn', prompt: '检查数据来源', images: [], status: 'running', codexAccepted: true,
    startedAt: '2026-01-01T00:01:00Z', items: [] };
  Object.assign(session, { agentKind: 'codex', status: 'running', turns: [source, later] });
  const attempts = [];
  const completed = Promise.withResolvers();
  await page.route('**/api/sessions/old-session/events', async route => {
    await completed.promise;
    await route.fulfill({ contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ type: 'state', session })}\n\n` });
  });
  const busy = '另一轮任务正在执行，请等待结束后再发送回答';
  const value = '过去两周';
  await page.route('**/api/sessions/old-session/turns/source-turn/user-input/call_async_report', async route => {
    const request = route.request();
    attempts.push([request.method(), request.postDataJSON()]);
    if (later.status === 'running') return route.fulfill({ status: 409, json: { error: busy } });
    const reply = { question: question.title, answer: value, questionItemId: JSON.stringify(['request_user_input_async', id, 0]) };
    const accepted = { ...later, id: 'reply-turn', startedAt: '2026-01-01T00:02:00Z',
      prompt: '<send_user_message_question_reply>\n' + JSON.stringify([reply]) + '\n</send_user_message_question_reply>' };
    session.turns.push(accepted);
    // The response can be a recent page that no longer contains the original question.
    await route.fulfill({ json: { ...session, turns: [later, accepted], historyNextCursor: 'before:later-turn' } });
  });

  await page.goto('/sessions/old-session');
  const card = page.getByRole('region', { name: 'CoCell 的问题' });
  const submit = card.getByRole('button', { name: '发送回答' });
  const input = card.getByRole('textbox');
  await input.fill(value);
  await submit.click();
  await expect(card.getByRole('alert')).toHaveText(busy);
  await expect(input).toHaveValue(value);
  await expect(submit).toBeEnabled();
  const expected = ['POST', { answer: value, answers: [value] }];
  expect(attempts).toEqual([expected]);
  later.status = session.status = 'completed';
  later.items.push({ id: 'done', type: 'agent_message', text: '来源检查完成' });
  completed.resolve();
  await expect(page.getByText('来源检查完成', { exact: true })).toBeVisible();
  await expect(input).toHaveValue(value);
  expect(attempts).toEqual([expected]);
  await submit.click();
  await expect(card).toContainText('已回答');
  await expect(submit).toHaveCount(0);
  await card.getByText(question.title, { exact: true }).click();
  await expect(card.locator('.user-input-answer')).toHaveText(value);
  expect(attempts).toEqual([expected, expected]);
  expect(ui.submissions).toEqual([]);
});

test('central Codex async receipt survives stale snapshots until same-turn history catches up', async ({ page, ui }) => {
  await ui.complete('paused');
  ui.projects.get('paused').centralRuntime = true;
  const session = ui.sessions.get('old-session');
  const questions = [{ title: '选择颜色', options: ['蓝色', '绿色'] }];
  const turn = id => ({ id, prompt: id, images: [], status: 'completed', codexAccepted: true,
    startedAt: session.createdAt, items: [{ type: 'agent_message', id: 'call_' + id, delivery: 'async', text: '', questions }],
    userInputRequests: [{ id: 'call_' + id, questions, status: 'pending', createdAt: session.createdAt }] });
  const old = turn('old'), current = { ...turn('current'), status: 'running' };
  Object.assign(session, { agentKind: 'codex', status: 'running', turns: [old, current], hasMore: false, historyNextCursor: null });
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { window.pushStateFrame = session => this.onmessage({ data: JSON.stringify({ type: 'state', session }) }); }
      close() {}
    };
  });
  const posts = [];
  await page.route('**/api/sessions/old-session/turns/*/user-input/*', route => {
    posts.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    // The server has acknowledged the answer but native history is still behind.
    return route.fulfill({ json: session });
  });
  await page.goto('/sessions/old-session');
  const card = page.locator('#turn-current .user-input-card');
  const older = page.locator('#turn-old .user-input-card');
  await card.getByRole('radio', { name: '绿色' }).check();
  await card.getByRole('button', { name: '发送回答' }).click();
  await expect(card).toContainText('已发送，等待同步');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(older).toContainText('等待回答');
  current.items.push({ type: 'agent_message', id: 'progress', text: '继续生成报告' });
  await page.evaluate(value => window.pushStateFrame(value), session);
  await expect(page.getByText('继续生成报告', { exact: true })).toBeVisible();
  await expect(card).toContainText('已发送，等待同步');
  Object.assign(current.userInputRequests[0], { status: 'queued', deliveryStatus: 'accepted' });
  await page.reload();
  await expect(card).toContainText('已发送，等待同步');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(older).toContainText('等待回答');
  const reply = { question: questions[0].title, answer: '绿色', questionItemId: JSON.stringify(['request_user_input_async', 'call_current', 0]) };
  current.additionalUserInputs = ['<send_user_message_question_reply>\n' + JSON.stringify([reply]) + '\n</send_user_message_question_reply>'];
  await page.evaluate(value => window.pushStateFrame(value), session);
  await expect(card).toContainText('已回答');
  await expect(older).toContainText('等待回答');
  expect(posts).toEqual([['/api/sessions/old-session/turns/current/user-input/call_current', { answer: '绿色', answers: ['绿色'] }]]);
  expect(ui.submissions).toEqual([]);
});

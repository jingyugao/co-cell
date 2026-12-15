import { test, expect } from './fixture.mjs';

test('existing conversations can change model and inference settings', async ({ page, ui }, testInfo) => {
  const modelOptions = [
    { id: 'channel-a-gpt', model: 'gpt-6-sol', channelId: 'channel-a', channelName: '渠道 A', label: 'gpt-6-sol（渠道 A）' },
    { id: 'channel-b-gpt', model: 'gpt-6-sol', channelId: 'channel-b', channelName: '渠道 B', label: 'gpt-6-sol（渠道 B）' },
  ];
  const defaults = { executionMode: 'sandbox', workingDirectory: '/home/agent/workspace', model: 'integration-model', modelReasoningEffort: 'medium', collaborationMode: 'plan', fastMode: true, sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true };
  ui.sessions.get('old-session').settings = { ...defaults };
  let sessionPatch;
  const sessionPatches = [];
  let persistedSettings = { ...defaults };
  await page.route('**/api/config**', route => route.fulfill({ json: {
    defaults: { ...defaults, model: 'gpt-6-sol', modelEntryId: 'channel-a-gpt', fastMode: false }, sandbox: { provider: 'cellbox', enabled: true, image: 'default', workingDirectory: defaults.workingDirectory },
    codexVersion: 'integration', approvalPolicy: 'never', auth: 'api-key', models: ['gpt-6-sol'], modelOptions,
    capabilities: { interactiveApprovals: false, tokenDeltas: false, sandboxPreviews: true },
  } }));
  await page.route('**/api/sessions/old-session', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    sessionPatch = route.request().postDataJSON();
    sessionPatches.push(sessionPatch);
    persistedSettings = { ...persistedSettings, ...sessionPatch.settings };
    await route.fulfill({ json: {
      id: 'old-session', projectId: 'paused', title: '旧会话', threadId: 'existing-thread', status: 'idle',
      settings: persistedSettings, turns: [], archivedAt: null,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } });
  });
  await page.goto('/sessions/old-session');
  const trigger = page.getByRole('button', { name: /^配置模型/ });
  await expect(trigger).toHaveAccessibleName('配置模型，当前 integration-model，Medium，Fast');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '配置', exact: true });
  const modelSelect = dialog.getByRole('combobox', { name: '模型', exact: true });
  await expect(modelSelect.locator('option')).toHaveText([
    'integration-model', 'gpt-6-sol（渠道 A）', 'gpt-6-sol（渠道 B）',
  ]);
  await modelSelect.selectOption('channel-b-gpt');
  expect(sessionPatches).toHaveLength(0);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => sessionPatch).toEqual({ settings: { model: 'gpt-6-sol', modelEntryId: 'channel-b-gpt' } });
  await expect(trigger).toHaveAccessibleName('配置模型，当前 gpt-6-sol，渠道 B，Medium，Fast');
  await trigger.click();
  await expect(modelSelect).toHaveValue('channel-b-gpt');
  const verifyBounds = async () => {
    await expect(dialog).toBeInViewport({ ratio: 1 });
    const bounds = await dialog.boundingBox();
    const viewport = page.viewportSize();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  };
  await verifyBounds();
  if (testInfo.project.name === 'ui-desktop') {
    const bounds = await dialog.boundingBox();
    const anchor = await trigger.boundingBox();
    expect(bounds.width).toBeLessThanOrEqual(336);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(anchor.y);
    expect(Math.abs(bounds.x + bounds.width - anchor.x - anchor.width)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 390, height: 844 });
    await verifyBounds();
    await expect(modelSelect).toHaveValue('channel-b-gpt');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await verifyBounds();
  }
  await testInfo.attach('model-configuration-open', { body: await page.screenshot(), contentType: 'image/png' });
  if (testInfo.project.name === 'ui-mobile') {
    await page.setViewportSize({ width: 320, height: 480 });
    await verifyBounds();
    await testInfo.attach('model-configuration-narrow', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await dialog.getByRole('combobox', { name: '推理强度' }).selectOption('high');
  await dialog.getByRole('combobox', { name: '速度' }).selectOption('standard');
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => sessionPatch).toEqual({ settings: { modelReasoningEffort: 'high', fastMode: false } });
  await expect(trigger).toHaveAccessibleName('配置模型，当前 gpt-6-sol，渠道 B，High');
  await trigger.click();
  await dialog.getByRole('button', { name: '恢复默认' }).click();
  await expect(modelSelect).toHaveValue('channel-a-gpt');
  await expect(dialog.getByRole('combobox', { name: '推理强度' })).toHaveValue('medium');
  await expect(dialog.getByRole('combobox', { name: '速度' })).toHaveValue('standard');
  expect(sessionPatches).toHaveLength(2);
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => sessionPatch).toEqual({ settings: { model: 'gpt-6-sol', modelEntryId: 'channel-a-gpt', modelReasoningEffort: 'medium' } });
  await trigger.click();
  await dialog.getByRole('combobox', { name: '推理强度' }).selectOption('low');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(dialog.getByRole('combobox', { name: '推理强度' })).toHaveValue('medium');
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  expect(sessionPatches).toHaveLength(3);
  await testInfo.attach('chat-model-picker', { body: await page.screenshot(), contentType: 'image/png' });

  await ui.openConversationSettings();
  const permission = page.getByRole('combobox', { name: '权限模式' });
  await expect(permission).toHaveValue('default');
  await permission.selectOption('read-only');
  await expect(page.getByRole('textbox', { name: '命令网络访问' })).toHaveValue('已关闭');
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(() => sessionPatch.settings.permissionMode).toBe('read-only');
  await expect(permission).toHaveCount(0);
  await ui.openConversationSettings();
  await expect(permission).toHaveValue('read-only');
});

test('central Codex refreshes an expired default without replacing or sending the draft', async ({ page, ui }) => {
  ui.projects.get('other').centralRuntime = true;
  const attempts = [];
  await page.route('**/api/config?projectId=other', route => {
    const model = attempts.length ? 'current' : 'expired';
    const id = 'agent-codex-' + model;
    return route.fulfill({ json: {
      defaults: { ...ui.sessions.get('old-session').settings, model, modelEntryId: id },
      sandbox: { enabled: true }, capabilities: { codex: true, claudeCode: true },
      modelOptions: [{ id, model, channelId: 'agent', channelName: '项目 Agent', label: model }],
    } });
  });
  await page.route('**/api/sessions', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts.push(route.request().postDataJSON().settings.model);
    return route.fulfill({ status: 409, json: { code: 'CODEX_MODEL_UNAVAILABLE', error: '当前模型已失效，请重新选择模型' } });
  });
  await page.goto('/projects/other');
  const picker = page.getByRole('button', { name: /^配置模型/ });
  await expect(picker).toContainText('expired');
  await ui.editor.fill('保留这条尚未提交的消息');
  const send = page.getByRole('button', { name: '发送任务' });
  await send.click();
  await expect(page.getByText(/请重新选择模型/).first()).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(ui.editor).toHaveValue('保留这条尚未提交的消息');
  await picker.click();
  const dialog = page.getByRole('dialog', { name: '配置', exact: true });
  const choices = dialog.getByRole('combobox', { name: '模型', exact: true });
  await expect(choices.locator('option:enabled')).toHaveText(['current']);
  await choices.selectOption('agent-codex-current');
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await expect(send).toBeEnabled();
  expect(attempts).toEqual(['expired']);
  await send.click();
  await expect.poll(() => attempts).toEqual(['expired', 'current']);
});

for (const central of [true, false]) test(`${central ? 'central' : 'Box'} Codex discovery failure allows explicit Claude use and retry without a default`, async ({ page, ui }) => {
  ui.projects.get('other').centralRuntime = central;
  let available = false;
  await page.route('**/api/config?projectId=other', route => route.fulfill({ json: {
    defaults: { ...ui.sessions.get('old-session').settings, model: '' },
    sandbox: { enabled: true }, capabilities: { codex: available, claudeCode: true },
    claudeDefaults: { model: 'claude', modelEntryId: 'claude-default' },
    modelOptions: available ? [{ id: 'current', model: 'current', channelId: 'agent', channelName: '项目 Agent', label: 'current' }] : [],
    codexModelError: available ? undefined : { code: 'CODEX_MODELS_UNAVAILABLE', error: '暂时无法读取渠道模型列表' },
  } }));
  await page.goto('/projects/other');
  await expect(page.getByText('暂时无法读取渠道模型列表')).toBeVisible();
  const engine = page.getByRole('combobox', { name: '执行引擎' });
  await expect(engine).toHaveValue('codex');
  await ui.editor.fill('保持草稿');
  const send = page.getByRole('button', { name: '发送任务' });
  await expect(send).toBeDisabled();
  await engine.selectOption('claude-code');
  await expect(send).toBeEnabled();
  await engine.selectOption('codex');
  available = true;
  await page.getByRole('button', { name: '刷新模型' }).click();
  await expect(page.getByText('请选择 Codex 模型')).toBeVisible();
  await expect(ui.editor).toHaveValue('保持草稿');
  await expect(send).toBeDisabled();
  await page.getByRole('button', { name: /^配置模型/ }).click();
  await expect(page.getByRole('combobox', { name: '模型', exact: true }).locator('option:enabled')).toHaveText(['current']);
});

test('central Codex does not treat an unrelated channel with the same model name as selected', async ({ page, ui }) => {
  ui.projects.get('paused').centralRuntime = true;
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.settings = { ...session.settings, modelEntryId: 'removed-channel-entry' };
  const model = session.settings.model;
  await page.route('**/api/config?projectId=paused', route => route.fulfill({ json: {
    defaults: { ...session.settings, modelEntryId: 'current-entry' },
    sandbox: { enabled: true }, capabilities: { codex: true },
    modelOptions: [{ id: 'current-entry', model, channelId: 'agent', channelName: '项目 Agent', label: model }],
  } }));
  await page.goto('/sessions/old-session');
  await expect(page.getByText('当前模型不可用，请重新选择模型')).toBeVisible();
  await ui.editor.fill('不要自动切换渠道');
  await expect(page.getByRole('button', { name: '发送任务' })).toBeDisabled();
  await page.getByRole('button', { name: /^配置模型/ }).click();
  const dialog = page.getByRole('dialog', { name: '配置', exact: true });
  const choices = dialog.getByRole('combobox', { name: '模型', exact: true });
  await expect(choices).toHaveValue('');
  await expect(dialog.getByRole('button', { name: '完成', exact: true })).toBeDisabled();
  await choices.selectOption('current-entry');
  await expect(dialog.getByRole('button', { name: '完成', exact: true })).toBeEnabled();
});

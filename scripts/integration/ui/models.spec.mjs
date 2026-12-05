import { test, expect } from './fixture.mjs';

test('Agent management configures both harnesses and offers explicit credential rotation and clearing', async ({ page }) => {
  let created;
  let updated;
  const defaultAgent = { id: 'default', name: '默认 Agent', description: '', revision: 'a'.repeat(64),
    remoteSkills: [], coCellSkillEnabled: true };
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  let profile;
  function saved(input, revision) {
    const harnesses = Object.fromEntries(Object.entries(input.harnesses).map(([kind, { credential, ...entry }]) =>
      [kind, { ...entry, hasCredential: credential === null ? false : Boolean(credential || profile?.harnesses[kind]?.hasCredential) }]));
    return { ...defaultAgent, id, name: input.name, revision: revision.repeat(64), harnesses };
  }
  await page.route('**/api/agents', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: profile ? [defaultAgent, profile] : [defaultAgent] });
    created = route.request().postDataJSON();
    profile = saved(created, 'b');
    await route.fulfill({ status: 201, json: profile });
  });
  await page.route('**/api/agents/' + id, async route => {
    updated = route.request().postDataJSON();
    profile = saved(updated, 'c');
    await route.fulfill({ json: profile });
  });
  await page.goto('/#models');
  await expect(page.getByRole('heading', { name: 'Agent 管理', exact: true })).toBeVisible();
  await expect(page.locator('.sidebar').getByRole('button', { name: '模型管理', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.getByLabel('Agent 名称', { exact: true }).fill('双引擎');
  await page.getByLabel('启用 Codex', { exact: true }).check();
  await page.getByLabel('Codex Endpoint', { exact: true }).fill('https://codex.example/v1');
  await page.getByLabel('Codex 默认模型', { exact: true }).fill('codex-model');
  await page.getByLabel('Codex 凭据', { exact: true }).fill('codex-test-credential');
  await page.getByLabel('启用 Claude Code', { exact: true }).check();
  await page.getByLabel('Claude Code Endpoint', { exact: true }).fill('https://claude.example');
  await page.getByLabel('Claude Code 默认模型', { exact: true }).fill('claude-model');
  await page.getByRole('combobox', { name: 'Claude Code 认证方式', exact: true }).selectOption('bearer');
  await page.getByLabel('Claude Code 凭据', { exact: true }).fill('claude-test-credential');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('Codex · codex-model　Claude Code · claude-model')).toBeVisible();
  expect(created.harnesses).toEqual({
    codex: { endpoint: 'https://codex.example/v1', model: 'codex-model', credential: 'codex-test-credential' },
    'claude-code': { endpoint: 'https://claude.example', model: 'claude-model', authMode: 'bearer', credential: 'claude-test-credential' },
  });
  await page.getByRole('button', { name: '编辑 Agent', exact: true }).click();
  await expect(page.getByLabel('Codex 凭据', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Claude Code 凭据', { exact: true })).toHaveValue('');
  await page.getByLabel('Codex 凭据', { exact: true }).fill('codex-rotated-credential');
  await page.getByLabel('清除已保存的 Claude Code 凭据', { exact: true }).check();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '运行配置已保存' })).toBeVisible();
  expect(updated.expectedRevision).toBe('b'.repeat(64));
  expect(updated.harnesses.codex.credential).toBe('codex-rotated-credential');
  expect(updated.harnesses['claude-code'].credential).toBeNull();
});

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
});

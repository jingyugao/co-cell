import { test, expect } from './fixture.mjs';

test('Agent management creates both engines and scopes runtime and general edits', async ({ page, ui }) => {
  let created;
  let updated;
  let revision = 10;
  const defaultAgent = { id: 'default', name: '默认 Agent', description: '', revision: 'a'.repeat(64),
    remoteSkills: [], skills: [], coCellSkillEnabled: true };
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  let profile;
  const discoveries = [];
  await page.route('**/api/agents/discover-models', route => {
    discoveries.push({ method: route.request().method(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { models: ['discovered-only'] } });
  });
  await page.route('**/api/agents/*/files', route => route.fulfill({ json: { files: [] } }));
  function saved(input) {
    const harnesses = !input.harnesses ? profile?.harnesses : Object.fromEntries(Object.entries(input.harnesses).map(([kind, { credential, ...entry }]) =>
      [kind, { ...entry, hasCredential: credential === null ? false : Boolean(credential || profile?.harnesses[kind]?.hasCredential) }]));
    return { ...defaultAgent, id, name: input.name, description: input.description,
      revision: (++revision).toString(16).repeat(64), harnesses };
  }
  await page.route('**/api/agents', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: profile ? [defaultAgent, profile] : [defaultAgent] });
    created = route.request().postDataJSON();
    profile = saved(created);
    await route.fulfill({ status: 201, json: profile });
  });
  await page.route('**/api/agents/' + id, async route => {
    updated = route.request().postDataJSON();
    profile = saved(updated);
    await route.fulfill({ json: profile });
  });
  await page.goto('/#models');
  await expect(page.getByRole('heading', { name: 'Agent 管理', exact: true })).toBeVisible();
  await expect(page.locator('.sidebar').getByRole('button', { name: '模型管理', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '新建 Agent', exact: true }).click();
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await page.getByLabel('Agent 名称', { exact: true }).fill('双引擎');
  const save = page.getByRole('button', { name: '保存', exact: true });
  const codexFields = page.getByRole('group', { name: 'Codex', exact: true });
  const claudeFields = page.getByRole('group', { name: 'Claude Code', exact: true });
  await page.getByLabel('启用 Codex', { exact: true }).check();
  await page.getByLabel('Codex Endpoint', { exact: true }).fill('https://codex.example/v1');
  await page.getByLabel('Codex 凭据', { exact: true }).fill('codex-test-credential');
  await codexFields.getByRole('button', { name: '获取全部模型', exact: true }).click();
  await expect(codexFields.getByRole('status')).toHaveText('渠道返回 1 个模型，已启用 0 个');
  await expect(save).toBeDisabled();
  await page.getByLabel('手动添加 Codex 模型').fill('codex-model');
  await page.getByLabel('手动添加 Codex 模型').press('Enter');
  await page.getByLabel('启用 Claude Code', { exact: true }).check();
  await page.getByLabel('Claude Code Endpoint', { exact: true }).fill('https://claude.example');
  await page.getByRole('combobox', { name: 'Claude Code 认证方式', exact: true }).selectOption('bearer');
  await page.getByLabel('Claude Code 凭据', { exact: true }).fill('claude-test-credential');
  await claudeFields.getByRole('button', { name: '获取全部模型', exact: true }).click();
  await expect(claudeFields.getByRole('status')).toHaveText('渠道返回 1 个模型，已启用 0 个');
  await expect(save).toBeDisabled();
  for (const model of ['claude-model', 'claude-extra']) {
    await page.getByLabel('手动添加 Claude Code 模型').fill(model);
    await claudeFields.getByRole('button', { name: '添加模型' }).click();
  }
  const codexDefault = codexFields.getByRole('radio', { name: '设为默认模型：codex-model', exact: true });
  const claudeDefault = claudeFields.getByRole('radio', { name: '设为默认模型：claude-extra', exact: true });
  await claudeDefault.check();
  await expect(codexDefault).toBeChecked();
  expect(discoveries).toEqual([
    { method: 'POST', body: { kind: 'codex', endpoint: 'https://codex.example/v1', credential: 'codex-test-credential' } },
    { method: 'POST', body: { kind: 'claude-code', endpoint: 'https://claude.example', authMode: 'bearer', credential: 'claude-test-credential' } },
  ]);
  await save.click();
  const runtime = page.getByRole('region', { name: '运行配置' });
  await expect(runtime.getByRole('listitem').filter({ hasText: 'Codex' })).toContainText('codex-model');
  await expect(runtime.getByRole('listitem').filter({ hasText: 'Claude Code' })).toContainText('claude-extra');
  const codex = { endpoint: 'https://codex.example/v1', model: 'codex-model', models: ['codex-model'] };
  const claude = { endpoint: 'https://claude.example', model: 'claude-extra', models: ['claude-extra', 'claude-model'], authMode: 'bearer' };
  expect(created.harnesses).toEqual({
    codex: { ...codex, credential: 'codex-test-credential' },
    'claude-code': { ...claude, credential: 'claude-test-credential' },
  });
  const runtimeCalls = ui.calls.length;
  await runtime.getByRole('button', { name: '编辑 Codex', exact: true }).click();
  await expect(page.getByLabel('Codex 凭据', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Claude Code 凭据', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Agent 名称', { exact: true })).toHaveCount(0);
  await page.getByLabel('Codex 凭据', { exact: true }).fill('codex-rotated-credential');
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: '运行配置已保存' })).toBeVisible();
  expect(updated).toEqual({ name: '双引擎', description: '', expectedRevision: 'b'.repeat(64),
    harnesses: { codex: { ...codex, credential: 'codex-rotated-credential' }, 'claude-code': claude },
  });

  await runtime.getByRole('button', { name: '编辑 Claude Code', exact: true }).click();
  await expect(page.getByLabel('Claude Code 凭据', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Codex 凭据', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('说明', { exact: true })).toHaveCount(0);
  await page.getByLabel('清除已保存的 Claude Code 凭据', { exact: true }).check();
  await save.click();
  await expect(page.getByRole('status').filter({ hasText: '运行配置已保存' })).toBeVisible();
  expect(updated).toEqual({ name: '双引擎', description: '', expectedRevision: 'c'.repeat(64),
    harnesses: { codex, 'claude-code': { ...claude, credential: null } },
  });
  await runtime.getByRole('button', { name: '编辑 Claude Code', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '清除已保存的 Claude Code 凭据', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await runtime.getByRole('button', { name: '编辑 Codex', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '清除已保存的 Codex 凭据', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();

  await page.getByRole('button', { name: '编辑 Agent', exact: true }).click();
  const general = page.getByRole('form', { name: '编辑 Agent' });
  await expect(general.getByRole('textbox')).toHaveCount(2);
  await expect(general.locator('fieldset, input[type=checkbox]')).toHaveCount(0);
  await page.getByLabel('说明', { exact: true }).fill('双引擎运行配置');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('双引擎运行配置', { exact: true })).toBeVisible();
  expect(updated).toEqual({ name: '双引擎', description: '双引擎运行配置', expectedRevision: 'd'.repeat(64) });
  expect(ui.calls.slice(runtimeCalls).filter(call => /^\/api\/(?:projects|sandboxes)(?:\/|$)/.test(call.path))).toEqual([]);
});

for (const [kind, label, otherKind] of [
  ['codex', 'Codex', 'claude-code'],
  ['claude-code', 'Claude Code', 'codex'],
]) {
  test(`Agent management discovers and selects ${label} models`, async ({ page, ui }) => {
    const endpoint = 'https://models.example/v1';
    const authMode = kind === 'claude-code' ? { authMode: 'api-key' } : {};
    const current = { endpoint, model: 'legacy-default', models: ['legacy-default', 'kept-model'], ...authMode };
    const other = { endpoint: 'https://other.example', model: 'other-default', models: ['other-default', 'other-alternate'],
      ...(otherKind === 'claude-code' ? { authMode: 'bearer' } : {}) };
    const profile = { id: 'default', name: '默认 Agent', description: '', revision: 'a'.repeat(64),
      remoteSkills: [], skills: [], coCellSkillEnabled: true,
      harnesses: { [kind]: { ...current, hasCredential: true }, [otherKind]: { ...other, hasCredential: true } } };
    const discoveries = [], saves = [];
    const longModel = `long-${'x'.repeat(190)}`;
    const catalog = ['a-candidate', 'kept-model', longModel,
      ...Array.from({ length: 500 }, (_, index) => `model-${index}`), 'z-candidate'];
    await page.route('**/api/agents', route => route.fulfill({ json: [profile] }));
    await page.route('**/api/agents/default/files', route => route.fulfill({ json: { files: [] } }));
    await page.route('**/api/agents/default', route => {
      saves.push(route.request().postDataJSON());
      return route.fulfill({ json: profile });
    });
    await page.route('**/api/agents/discover-models', route => {
      discoveries.push({ method: route.request().method(), body: route.request().postDataJSON() });
      if (discoveries.length === 2) return route.fulfill({ status: 502, json: { error: '模型渠道暂时不可用' } });
      if (discoveries.length === 3) return; // Keep the request pending until the connection changes.
      return route.fulfill({ json: { models: discoveries.length === 1 ? catalog : [] } });
    });
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto('/#files');
    await expect(page.getByRole('region', { name: '使用项目' })).toContainText('暂停项目');
    const runtimeCalls = ui.calls.length;
    await page.getByRole('button', { name: `编辑 ${label}`, exact: true }).click();
    const form = page.getByRole('form', { name: `编辑 ${label}`, exact: true });
    const save = form.getByRole('button', { name: '保存', exact: true });
    const discover = form.getByRole('button', { name: '获取全部模型', exact: true });
    const enabled = name => form.getByRole('checkbox', { name, exact: true });
    const defaultModel = name => form.getByRole('radio', { name: `设为默认模型：${name}`, exact: true });
    const filter = form.getByRole('textbox', { name: `筛选 ${label} 模型`, exact: true });
    const credential = form.getByLabel(`${label} 凭据`, { exact: true });
    await expect(defaultModel('legacy-default')).toBeChecked();
    await expect(credential).toHaveValue('');
    await discover.click();
    await expect(form.getByRole('status')).toHaveText('渠道返回 504 个模型，已启用 2 个');
    const unreturned = form.getByText('当前渠道未返回', { exact: true });
    await expect(unreturned).toHaveCount(1);
    const legacyRow = form.getByRole('listitem').filter({
      has: page.getByRole('checkbox', { name: 'legacy-default', exact: true }),
    });
    await expect(legacyRow).toContainText('当前渠道未返回');
    await expect(enabled('legacy-default')).toBeChecked();
    await expect(enabled('kept-model')).toBeChecked();
    await expect(defaultModel('legacy-default')).toBeChecked();
    await expect(enabled('a-candidate')).not.toBeChecked();
    await expect(defaultModel('a-candidate')).toBeDisabled();

    await filter.fill('LONG-');
    await expect(enabled(longModel)).toBeVisible();
    await expect(enabled('legacy-default')).toHaveCount(0);
    await expect.poll(() => form.evaluate(element =>
      [document.documentElement, element, ...element.querySelectorAll('fieldset, .agent-models-list')]
        .every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    await filter.fill('z-candidate');
    await enabled('z-candidate').check();
    await defaultModel('z-candidate').check();
    await filter.clear();
    await expect(defaultModel('legacy-default')).not.toBeChecked();
    await expect(defaultModel('z-candidate')).toBeChecked();
    await expect(form.getByRole('status')).toHaveText('渠道返回 504 个模型，已启用 3 个');

    await discover.click();
    await expect(form.getByRole('alert')).toHaveText('模型渠道暂时不可用');
    await expect(defaultModel('z-candidate')).toBeChecked();
    await expect(form.getByRole('status')).toHaveText('渠道返回 504 个模型，已启用 3 个');
    await expect(enabled('legacy-default')).toBeChecked();
    await credential.fill('fixture-replacement');
    await discover.click();
    await expect(form.getByRole('button', { name: '获取中…', exact: true })).toBeDisabled();
    await expect.poll(() => discoveries.length).toBe(3);
    const cancelled = page.waitForEvent('requestfailed', request => request.url().endsWith('/api/agents/discover-models'));
    await form.getByLabel(`清除已保存的 ${label} 凭据`, { exact: true }).check();
    await cancelled;
    await expect(form).not.toContainText('fixture-replacement');
    await expect(defaultModel('z-candidate')).toBeChecked();
    await expect(form.getByRole('alert')).toHaveCount(0);

    await discover.click();
    await expect(form.getByRole('status')).toHaveText('渠道返回 0 个模型，已启用 3 个');
    await expect(unreturned).toHaveCount(3);
    await enabled('z-candidate').uncheck();
    await expect(defaultModel('z-candidate')).toBeDisabled();
    await expect(defaultModel('legacy-default')).toBeChecked();
    await enabled('z-candidate').check();
    await expect(defaultModel('legacy-default')).toBeChecked();
    await enabled('z-candidate').uncheck();
    await enabled('legacy-default').uncheck();
    await expect(defaultModel('kept-model')).toBeChecked();
    await enabled('kept-model').uncheck();
    await expect(form.getByText('请至少启用一个模型。', { exact: true })).toBeVisible();
    await expect(save).toBeDisabled();
    await form.getByLabel(`${label} Endpoint`).press('Enter');
    expect(saves).toEqual([]);

    const manual = form.getByRole('textbox', { name: `手动添加 ${label} 模型`, exact: true });
    await manual.fill('z-manual');
    await manual.press('Enter');
    await expect(defaultModel('z-manual')).toBeChecked();
    await manual.fill('a-manual');
    await form.getByRole('button', { name: '添加模型', exact: true }).click();
    await manual.fill(' a-manual ');
    await expect(form.getByRole('button', { name: '添加模型', exact: true })).toBeDisabled();
    await expect(form.getByRole('status')).toHaveText('渠道返回 0 个模型，已启用 2 个');
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: '运行配置已保存' })).toBeVisible();
    expect(discoveries).toEqual([{}, {}, { credential: 'fixture-replacement' }, { credential: null }].map(patch => ({
      method: 'POST', body: { kind, endpoint, agentId: profile.id, ...authMode, ...patch },
    })));
    expect(saves).toEqual([{ name: profile.name, description: '', expectedRevision: profile.revision,
      harnesses: { [kind]: { endpoint, model: 'z-manual', models: ['a-manual', 'z-manual'], ...authMode, credential: null },
        [otherKind]: other },
    }]);
    expect(ui.calls.slice(runtimeCalls).filter(call => /^\/api\/(?:projects|sandboxes)(?:\/|$)/.test(call.path))).toEqual([]);
  });
}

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

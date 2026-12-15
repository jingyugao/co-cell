import { test, expect } from './fixture.mjs';

const builtinPath = 'deploy/box-wrap/skills/co-cell/SKILL.md';
const builtinText = '# CoCell\nBuilt-in skill contents.\n';
const options = { configured: true, fileDrafts: true, draftStorageConfigured: true, bases: [{ name: 'base', digest: 'a'.repeat(64) }],
  models: { codex: ['codex-offline'], 'claude-code': ['claude-offline'] }, marketplaces: ['team'] };
const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const save = page => page.getByRole('button', { name: '保存文件', exact: true });
const file = (tree, name) => tree.getByRole('button', { name, exact: true });

test('Agent management opens real read-only text and saves, renames and deletes draft files', async ({ page, ui }) => {
  let draft = { id, name: '团队 Agent', version: 'v1', files: { Agentfile: 'FROM base\n', 'AGENTS.md': '# Original' } };
  const writes = [];
  await page.route('**/api/agent-builder/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith('/options')) return route.fulfill({ json: options });
    if (url.pathname.endsWith('/builtin')) return route.fulfill({ json: { paths: [builtinPath] } });
    if (url.pathname.endsWith('/builtin/content') && url.searchParams.get('path') === builtinPath)
      return route.fulfill({ json: { path: builtinPath, content: builtinText } });
    if (url.pathname.endsWith('/drafts')) return route.fulfill({ json: [{ id, name: draft.name, version: draft.version }] });
    if (url.pathname.endsWith('/builds')) return route.fulfill({ json: [] });
    if (url.pathname.endsWith('/drafts/' + id)) {
      if (request.method() === 'GET') return route.fulfill({ json: draft });
      const input = request.postDataJSON();
      writes.push(input);
      if (input.expectedVersion !== draft.version) return route.fulfill({ status: 409, json: { error: '草稿已修改，请刷新后重试' } });
      draft = { ...draft, files: input.files, version: 'v' + (writes.length + 1) };
      return route.fulfill({ json: draft });
    }
    return route.fulfill({ status: 404 });
  });
  await page.setViewportSize({ width: 320, height: 750 });
  await page.goto('/#files');
  await page.getByRole('button', { name: '新建草稿', exact: true }).click();
  const builtin = page.getByRole('region', { name: 'CoCell 内置', exact: true });
  const mine = page.getByRole('region', { name: '我的文件', exact: true });
  const editor = page.getByRole('region', { name: '文件编辑器' });
  const content = editor.getByLabel('文件内容');
  await file(builtin, builtinPath).click();
  await expect(content).toHaveValue(builtinText);
  await expect(content).toHaveAttribute('readonly', '');
  await expect(editor.getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: draft.name }).click();
  await file(mine, 'AGENTS.md').click();
  await expect(content).toHaveValue('# Original');
  await content.fill('# Updated');
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: /默认 Agent/ }).click();
  await expect(content).toHaveValue('# Updated');
  page.once('dialog', dialog => dialog.dismiss());
  await file(builtin, builtinPath).click();
  await expect(content).toHaveValue('# Updated');

  draft = { ...draft, files: { ...draft.files, 'AGENTS.md': '# Latest' }, version: 'other' };
  await save(page).click();
  await expect(page.getByRole('alert')).toContainText('草稿已修改');
  await expect(content).toHaveValue('# Updated');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '重新加载草稿' }).click();
  await file(mine, 'AGENTS.md').click();
  await expect(content).toHaveValue('# Latest');
  await content.fill('# Saved');
  await save(page).click();
  await expect(page.getByRole('status').filter({ hasText: '草稿已保存' })).toBeVisible();
  await file(mine, '新建文件').click();
  await editor.getByLabel('文件路径').fill('hooks/start.sh');
  await content.fill('echo hello\n');
  await file(editor, '创建文件').click();
  await expect(file(mine, 'hooks/start.sh')).toBeVisible();
  await file(editor, '重命名').click();
  await editor.getByLabel('文件路径').fill('hooks/ready.sh');
  await save(page).click();
  await expect(file(mine, 'hooks/start.sh')).toHaveCount(0);
  await file(mine, 'hooks/ready.sh').click();
  await expect(content).toHaveValue('echo hello\n');
  page.once('dialog', dialog => dialog.accept());
  await file(editor, '删除文件').click();
  await expect(file(mine, 'hooks/ready.sh')).toHaveCount(0);
  await file(mine, 'AGENTS.md').click();
  await expect(content).toHaveValue('# Saved');
  expect(writes.map(entry => entry.expectedVersion)).toEqual(['v1', 'other', 'v3', 'v4', 'v5']);
  expect(draft.files).toEqual({ Agentfile: 'FROM base\n', 'AGENTS.md': '# Saved' });
  expect(ui.calls.filter(call => call.method !== 'GET' && call.path.startsWith('/api/projects'))).toEqual([]);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});

test('central defaults require fresh confirmation and leave pinned releases and other projects alone', async ({ page, ui }) => {
  const profile = { id: 'default', name: '默认 Agent', description: '为跟随此 Agent 的项目提供默认模型和工作约定。',
    revision: 'a'.repeat(64), remoteSkills: [], skills: [], coCellSkillEnabled: true, centralDefaultsEnabled: true,
    harnesses: { codex: { model: 'gpt-6.2-sol' }, 'claude-code': { model: 'glm-5.4' } } };
  const release = { ...profile, id, name: '审查助手', centralDefaultsEnabled: false,
    release: { digest: 'sha256:' + 'a'.repeat(64), harnessRevision: 'b'.repeat(64) } };
  Object.assign(ui.projects.get('other'), { name: '产品研发', centralRuntime: true });
  ui.projects.set('review', { ...ui.projects.get('other'), name: '发布检查', id: 'review', agentProfileId: id });
  const writes = [];
  await page.route('**/api/agents', route => route.fulfill({ json: [release, profile] }));
  await page.route('**/api/agents/*/files', route => route.fulfill({ json: { files: [{ path: 'AGENTS.md', editable: true }] } }));
  await page.route('**/api/agents/*/files/content?*', route => route.fulfill({ json: { path: 'AGENTS.md', content: '# 工作约定' } }));
  await page.route('**/api/agent-builder/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith('/options') ? options : path.endsWith('/builtin') ? { paths: [] } : [] });
  });
  await page.route('**/api/agent-builder/drafts/import-profile/default', route =>
    route.fulfill({ json: { id, name: '默认 Agent 副本', version: 'v1', files: { 'agent.yaml': 'name: 默认 Agent 副本' } } }));
  await page.route('**/api/agents/default/model-defaults', route => route.fulfill({ json: {
    revision: 'r' + writes.length, engines: {
      codex: { originalModel: 'gpt-6.2-sol', model: profile.centralModelDefaults?.codex ?? 'gpt-6.2-sol', models: ['gpt-6.2-sol', 'gpt-6.3-astra'] },
      'claude-code': { originalModel: 'glm-5.4', model: 'glm-5.4', models: [], error: '渠道暂不可用' },
    },
  } }));
  await page.route('**/api/agents/default/model-defaults/codex', route => {
    const input = route.request().postDataJSON();
    writes.push(input);
    if (writes.length === 1) return route.fulfill({ status: 409, json: { error: '默认偏好已更新' } });
    profile.centralModelDefaults = input.model ? { codex: input.model } : {};
    return route.fulfill({ json: profile });
  });
  await page.goto('/#files');
  const edit = page.getByRole('button', { name: '更改 Codex 默认模型' });
  const dialog = page.getByRole('dialog');
  const submit = dialog.getByRole('button', { name: '确认保存' });
  await edit.click();
  await dialog.getByRole('combobox').selectOption('gpt-6.3-astra');
  await expect(dialog).toContainText('产品研发');
  await expect(dialog).not.toContainText(/暂停项目|发布检查/);
  await expect(dialog).toContainText('gpt-6.2-sol');
  expect(writes).toEqual([]);
  await submit.click();
  await expect(dialog.getByRole('alert')).toContainText('默认偏好已更新');
  await dialog.getByRole('button', { name: '重新加载' }).click();
  await expect(submit).toBeDisabled();
  await dialog.getByRole('combobox').selectOption('gpt-6.3-astra');
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('gpt-6.3-astra', { exact: true })).toBeVisible();
  await edit.click();
  await dialog.getByRole('button', { name: '恢复原始偏好' }).click();
  await submit.click();
  await expect(page.getByText('gpt-6.2-sol', { exact: true })).toBeVisible();
  expect(writes).toEqual([{ expectedRevision: 'r0', model: 'gpt-6.3-astra' },
    { expectedRevision: 'r1', model: 'gpt-6.3-astra' }, { expectedRevision: 'r2', model: null }]);
  await page.getByRole('button', { name: '更改 Claude Code 默认模型' }).click();
  await expect(dialog).toContainText('渠道暂不可用');
  await expect(dialog).toContainText('使用运行时默认值');
  await expect(submit).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: /审查助手/ }).click();
  await expect(edit).toHaveCount(0);
  await page.getByRole('button', { name: /使用项目/ }).click();
  await expect(page.getByText('发布检查')).toBeVisible();
  await page.getByRole('button', { name: '文件', exact: true }).click();
  await page.getByRole('button', { name: 'AGENTS.md' }).click();
  await expect(page.getByText('# 工作约定')).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.getByRole('button', { name: /默认 Agent/ }).click();
  await page.getByRole('button', { name: '复制到草稿' }).click();
  await expect(page.getByLabel('文件内容')).toHaveValue('name: 默认 Agent 副本');
  await expect(page.getByRole('region', { name: '构建草稿' })).toContainText('默认 Agent 副本');
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

test('editing a connection preserves both model catalogs and requires explicit credentials for a new destination', async ({ page, ui }) => {
  const codex = { endpoint: 'https://models.example.test/' + 'path'.repeat(36) + '/v1', model: 'code', models: ['code', 'fast'] };
  const claude = { endpoint: 'https://messages.example.test', model: 'think', models: ['think', 'review'], authMode: 'api-key' };
  const profile = { id: 'default', name: '默认 Agent', description: '保留说明', revision: 'a'.repeat(64),
    centralModelDefaults: { codex: 'fast' }, remoteSkills: [], skills: [], coCellSkillEnabled: true,
    harnesses: { codex: { ...codex, hasCredential: true }, 'claude-code': { ...claude, hasCredential: true } } };
  const release = { ...profile, id, name: '审查助手', release: { digest: 'sha256:' + 'a'.repeat(64), harnessRevision: 'b'.repeat(64) } };
  const writes = [];
  let unavailable = false;
  await page.route('**/api/agents', route => unavailable ? route.fulfill({ status: 503, json: { error: 'offline' } })
    : route.fulfill({ json: [{ ...profile, centralDefaultsEnabled: true }, release] }));
  await page.route('**/api/agent-builder/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith('/options') ? options : path.endsWith('/builtin') ? { paths: [] } : [] });
  });
  await page.route('**/api/agents/default', route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    const { credential, ...next } = body.harnesses['claude-code'];
    profile.harnesses['claude-code'] = { ...next, hasCredential: Boolean(credential) };
    profile.revision = 'b'.repeat(64);
    return route.fulfill({ json: profile });
  });
  await page.goto('/#files');
  await expect(page.getByText(codex.endpoint, { exact: true })).toBeVisible();
  expect(await page.locator('.agent-models').first().evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const edit = page.getByRole('button', { name: '编辑 Claude Code 连接' });
  await edit.click();
  const dialog = page.getByRole('dialog', { name: '编辑 Claude Code 连接' });
  const save = dialog.getByRole('button', { name: '保存连接' });
  const key = dialog.locator('input[type=password]');
  await expect(dialog).toContainText('新建会话');
  await expect(key).toHaveValue('');
  await key.fill('synthetic-replacement');
  await dialog.getByLabel('API Endpoint').fill(claude.endpoint + '/other');
  await expect(key).toHaveValue('');
  await expect(save).toBeDisabled();
  await key.fill('synthetic-replacement');
  await dialog.getByLabel('认证方式').selectOption('bearer');
  await expect(key).toHaveValue('');
  await expect(save).toBeDisabled();
  await dialog.getByLabel('清除已保存的密钥').check();
  unavailable = true;
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('未提交修改');
  expect(writes).toEqual([]);
  unavailable = false;
  profile.name = '改名后的 Agent';
  profile.description = '另一位管理员更新的说明';
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([{ name: profile.name, description: profile.description, expectedRevision: 'a'.repeat(64),
    harnesses: { codex, 'claude-code': { ...claude, authMode: 'bearer', endpoint: claude.endpoint + '/other', credential: null } } }]);
  await expect(page.getByText('API Key 未配置', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '更改 Codex 默认模型' })).toBeVisible();
  await expect(page.getByText('fast', { exact: true })).toBeVisible();
  await edit.click();
  await dialog.getByLabel('API Endpoint').fill('https://example.test/v1?secret=invalid');
  await key.fill('synthetic-replacement');
  await expect(save).toBeDisabled();
  await dialog.getByLabel('API Endpoint').fill('https://another.example.test');
  await key.fill('synthetic-replacement');
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(writes[1]).toMatchObject({ expectedRevision: 'b'.repeat(64), harnesses: {
    'claude-code': { credential: 'synthetic-replacement', endpoint: 'https://another.example.test' },
  } });
  await expect(page.locator('.agent-detail')).not.toContainText('synthetic-replacement');
  await edit.click();
  await key.fill('synthetic-again');
  profile.revision = 'c'.repeat(64);
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('配置已变化');
  expect(writes).toHaveLength(2);
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: /审查助手/ }).click();
  await expect(page.getByText(claude.endpoint, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /编辑.*连接/ })).toHaveCount(0);
  expect(ui.calls.filter(call => call.method !== 'GET')).toEqual([]);
});

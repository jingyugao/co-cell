import { test, expect } from './fixture.mjs';

test('API resource management shows the display name and saves edits against the stable service name', async ({ page, ui }) => {
  const resource = { name: 'ds', description: 'Workflow scheduler', endpoint: 'https://scheduler.example/',
    authHeader: 'Authorization', authScheme: 'Bearer', headerNames: [], revision: 'previous' };
  let row = resource;
  await page.route('**/api/proxy-resources**', async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: [row] });
    expect(request.method()).toBe('PUT');
    expect(new URL(request.url()).pathname).toBe('/api/proxy-resources/ds');
    const input = request.postDataJSON();
    expect(input).toEqual({ name: 'ds', displayName: 'DolphinScheduler', description: resource.description,
      endpoint: resource.endpoint, authHeader: resource.authHeader, authScheme: resource.authScheme, headers: [], revision: 'previous' });
    row = { ...row, displayName: input.displayName, revision: 'current' };
    return route.fulfill({ json: row });
  });

  await page.goto('/#api-resources');
  const card = page.getByRole('article').filter({ hasText: 'Workflow scheduler' });
  await expect(card.getByRole('heading', { name: 'ds', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑 ds' });
  await expect(editor.getByLabel('服务名')).toBeDisabled();
  await expect(editor.getByLabel('服务名')).toHaveValue('ds');
  await expect(editor.getByLabel('显示名（可选）')).toHaveValue('');
  await editor.getByLabel('显示名（可选）').fill('DolphinScheduler');
  await editor.getByRole('button', { name: '保存服务' }).click();
  await expect(editor).toBeHidden();
  await expect(card.getByRole('heading', { name: 'DolphinScheduler', exact: true })).toBeVisible();
  await expect(card.getByText('ds', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新列表' }).click();
  await expect(card.getByRole('heading', { name: 'DolphinScheduler', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '编辑 DolphinScheduler' }).getByLabel('显示名（可选）')).toHaveValue('DolphinScheduler');
});

test('API management separates configured services, role grants and project access before a save', async ({ page, ui }) => {
  const service = { name: 'glab', description: 'Fixture', endpoint: 'https://git.example/api/v4',
    authHeader: 'Authorization', authScheme: 'Bearer', headerNames: [], revision: 'revision' };
  const role = { id: 'reader', name: '代码检索', permissions: [{ tool: 'hindsight', enabled: true }], apiResources: ['glab'] };
  const tools = [{ name: 'glab', kind: 'tool', httpResource: 'glab' }];
  let catalogReads = 0;
  await page.route('**/api/proxy-resources', route => route.fulfill({ json: [service] }));
  await page.route('**/api/tools', route => { catalogReads++; return route.fulfill({ json: tools }); });
  await page.route('**/api/tool-roles', route => route.fulfill({ json: {
    managedTools: [{ name: 'hindsight', enabled: true }, { name: 'lark-cli', enabled: true }],
    nativeTools: [{ name: 'meegle', enabled: false }],
    roles: [role], defaultRoleId: role.id, availableApiResources: ['glab'], httpTools: [{ name: 'glab', enabled: true }],
  } }));
  let assignment = null;
  await page.route('**/api/projects/paused/tool-role', route => {
    if (route.request().method() === 'PUT') assignment = route.request().postDataJSON();
    return route.fulfill({ json: { roleId: assignment?.roleId ?? null, permissions: assignment ? role.permissions : [], apiResources: assignment ? ['glab'] : [] } });
  });
  await page.goto('/#api-resources');
  const card = page.getByRole('article').filter({ hasText: 'Fixture' });
  await expect(card.getByText('已配置', { exact: true })).toBeVisible();
  await expect(card).toContainText('已配置 HTTP 中转');
  await expect(card).toContainText('代码检索');
  const existing = page.getByRole('region', { name: '已有工具与授权' });
  const recall = existing.getByRole('listitem').filter({ hasText: 'hindsight' });
  await expect(recall).toContainText('部分只读命令经 HTTP');
  await expect(recall).toContainText('1 个角色已授权');
  const lark = existing.getByRole('listitem').filter({ hasText: 'lark-cli' });
  await expect(lark).toContainText('CLI 网关');
  await expect(lark).toContainText('沿用已有登录身份');
  await expect(existing).toContainText('无法读取项目文件、环境变量或交互输入');
  await expect(lark).toContainText('尚未授权');
  await expect(existing.getByRole('listitem').filter({ hasText: 'meegle' })).toContainText('已停用');
  await expect(existing).not.toContainText('glab');
  expect(catalogReads).toBe(0);
  await page.getByRole('tab', { name: '项目授权' }).click();
  await page.getByRole('combobox', { name: '项目', exact: true }).selectOption('paused');
  const edit = page.getByRole('button', { name: '查看与调整授权' });
  await edit.click();
  const dialog = page.getByRole('dialog', { name: '暂停项目 工具权限' });
  await dialog.getByRole('radio', { name: '代码检索 默认角色' }).check();
  await expect(dialog).toContainText('已授权 API · 无');
  await expect(dialog).toContainText('API 服务 · glab');
  await expect(dialog).toContainText('修改角色不会撤销这些凭据');
  expect(assignment).toBeNull();
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(assignment).toEqual({ roleId: role.id });
  await edit.click();
  await expect(dialog).toContainText('已授权 API · glab');
  await expect(dialog).toContainText('已授权工具 · hindsight');
});

test('changing a shared CLI to HTTP requires confirmation and preserves native settings for rollback', async ({ page, ui }) => {
  const definition = { name: 'glab', version: 3, enabled: true, credentialMode: 'shared',
    credentialPath: '.config/glab-cli/config.yml', args: ['--fixture'], env: {}, executable: 'glab' };
  await page.route('**/api/tool-definitions', route => route.fulfill({ json: [definition] }));
  await page.route('**/api/tools/glab/credentials', route => route.fulfill({ json: { entries: [], roots: [], registrations: [] } }));
  let saved;
  await page.route('**/api/tool-definitions/glab', route => {
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { ...saved, version: 4 } });
  });
  await page.goto('/#connections');
  const card = page.getByRole('article', { name: 'glab' });
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.getByRole('dialog', { name: '编辑工具：glab' });
  await editor.getByLabel('可执行文件').fill('unexpected');
  await editor.getByLabel('环境变量（JSON 对象）').fill('unfinished draft');
  await editor.getByLabel('凭据模式').selectOption('http');
  await expect(editor).toContainText('co-cell glab api <path>');
  await expect(editor.getByLabel('主凭据文件路径')).toHaveCount(0);
  page.once('dialog', dialog => dialog.dismiss());
  await editor.getByRole('button', { name: '保存工具' }).click();
  await expect(editor).toBeVisible();
  expect(saved).toBeUndefined();
  page.once('dialog', dialog => dialog.accept());
  await editor.getByRole('button', { name: '保存工具' }).click();
  await expect(editor).toBeHidden();
  expect(saved).toMatchObject({ ...definition, credentialMode: 'http' });
  await expect(card.getByRole('button', { name: '查看凭据' })).toHaveCount(0);
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByLabel('凭据模式').selectOption('shared');
  await expect(editor.getByLabel('主凭据文件路径')).toHaveValue(definition.credentialPath);
  page.once('dialog', dialog => dialog.accept());
  await editor.getByRole('button', { name: '保存工具' }).click();
  await expect(editor).toBeHidden();
  expect(saved).toMatchObject({ ...definition, version: 4 });
  await page.getByRole('button', { name: '添加工具' }).click();
  const trial = page.getByRole('dialog', { name: '添加工具' });
  await trial.getByLabel('工具名').fill('glab-http');
  await expect(trial.getByLabel('凭据模式')).toHaveValue('http');
  await expect(trial).toContainText('/api/v4');
  await trial.getByLabel('工具名').fill('lark-cli-http');
  await expect(trial).toContainText('不含 /open-apis');
  await expect(trial).toContainText('co-cell help lark-cli-http');
  await trial.getByLabel('工具名').fill('meegle-http');
  await expect(trial).toContainText('不含 /open_api');
  await expect(trial).toContainText('workitem meta-create-fields');
  await expect(trial.getByLabel('主凭据文件路径')).toHaveCount(0);
});

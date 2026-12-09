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
  await editor.getByRole('button', { name: '保存资源' }).click();
  await expect(editor).toBeHidden();
  await expect(card.getByRole('heading', { name: 'DolphinScheduler', exact: true })).toBeVisible();
  await expect(card.getByText('ds', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '刷新列表' }).click();
  await expect(card.getByRole('heading', { name: 'DolphinScheduler', exact: true })).toBeVisible();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '编辑 DolphinScheduler' }).getByLabel('显示名（可选）')).toHaveValue('DolphinScheduler');
});

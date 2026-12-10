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
  const builtin = page.getByRole('region', { name: 'CoCell 内置', exact: true });
  const mine = page.getByRole('region', { name: '我的文件', exact: true });
  const editor = page.getByRole('region', { name: '文件编辑器' });
  const content = editor.getByLabel('文件内容');
  await file(builtin, builtinPath).click();
  await expect(content).toHaveValue(builtinText);
  await expect(content).toHaveAttribute('readonly', '');
  await expect(editor.getByRole('button')).toHaveCount(0);
  await page.getByRole('combobox', { name: '草稿', exact: true }).selectOption(id);
  await file(mine, 'AGENTS.md').click();
  await expect(content).toHaveValue('# Original');
  await content.fill('# Updated');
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

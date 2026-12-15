import { test, expect } from './fixture.mjs';

test('Agent Skills pin selected versions and keep builtins, legacy metadata and fixed releases separate', async ({ page, ui }) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const source = { kind: 'github', repository: 'https://github.com/example/tools', directory: 'review', ref: 'main', commit: 'a'.repeat(40) };
  const item = { id, name: 'review', revision: 'a'.repeat(64), source };
  const binding = { skillId: id, name: item.name, source, revision: 'b'.repeat(64), latestRevision: item.revision, updateAvailable: true };
  const profile = { id: 'default', name: '默认 Agent', description: '', revision: '1'.repeat(64), skills: [binding],
    coCellSkillEnabled: true, remoteSkills: [{ name: item.name, ...source }] };
  const release = { ...profile, id: '22222222-2222-4222-8222-222222222222', name: '固定助手', skills: [], remoteSkills: [],
    release: { digest: 'sha256:' + 'b'.repeat(64), harnessRevision: 'c'.repeat(64) } };
  await page.route('**/api/agent-builder/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith('/options') ? { draftStorageConfigured: true, bases: [] } : path.endsWith('/builtin') ? { paths: [] } : [] });
  });
  await page.route('**/api/agents', route => route.fulfill({ json: [profile, release] }));
  await page.route('**/api/skills', route => route.fulfill({ json: [item,
    { id: 'builtin:co-cell', name: 'co-cell', source: { kind: 'builtin' }, revision: 'c'.repeat(64) },
    { id: '33333333-3333-4333-8333-333333333333', name: 'notes', source: { kind: 'local' }, revision: 'd'.repeat(64) },
  ] }));
  const writes = [];
  const pending = Promise.withResolvers();
  await page.route('**/api/agents/*/**', route => {
    const request = route.request();
    const body = request.postDataJSON();
    writes.push([request.method(), new URL(request.url()).pathname, body]);
    if (writes.length === 4) return pending.promise.then(() => route.fulfill({ status: 409, json: { error: 'Agent 已修改' } }));
    profile.revision = String(writes.length + 1).repeat(64);
    profile.skills = request.method() === 'DELETE' ? [] : [{ ...binding, revision: item.revision, updateAvailable: false }];
    return route.fulfill({ json: profile });
  });

  await page.goto('/#files');
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = async name => {
    const [message] = await Promise.all([
      page.waitForEvent('dialog').then(async dialog => { await dialog.accept(); return dialog.message(); }),
      button(name).click(),
    ]);
    expect(message).toContain('新建会话');
    expect(message).not.toMatch(/关联|个项目|影响范围/);
  };
  await button('Skill').click();
  await expect(page.getByText(/GitHub · example\/tools/)).toBeVisible();
  await expect(page.getByText(/本地 ·/)).toBeVisible();
  await expect(button('启用 co-cell')).toHaveCount(0);
  await expect(page.locator('.agent-detail')).toContainText('新建会话');
  await expect(page.locator('.agent-detail')).not.toContainText(/使用项目|个项目|影响范围/);
  await confirm('更新 review');
  await expect(button('更新 review')).toHaveCount(0);
  await confirm('停用 review');
  await expect(button('启用 review')).toBeVisible();
  await button('概览').click();
  await expect(page.getByText(/review/)).toHaveCount(0);
  await button('Skill').click();
  await confirm('启用 review');
  await expect(button('停用 review')).toBeVisible();
  await confirm('停用内置 Skill');
  try {
    await expect(button('概览')).toBeDisabled();
    await expect(page.getByRole('button', { name: /固定助手/ })).toBeDisabled();
    await expect(button('新建草稿')).toBeDisabled();
  } finally { pending.resolve(); }
  await expect(page.getByRole('alert')).toContainText('默认 Agent');
  await expect(page.getByRole('alert')).toContainText('Agent 已修改');
  await expect(button('概览')).toBeEnabled();
  await expect(button('停用内置 Skill')).toBeEnabled();
  await page.getByRole('button', { name: /固定助手/ }).click();
  await button('Skill').click();
  await expect(page.getByText(/固定版本的自定义 Skill/)).toBeVisible();
  await expect(button('停用内置 Skill')).toHaveCount(0);
  await expect(button('启用 review')).toHaveCount(0);
  expect(writes).toEqual([
    ['POST', '/api/agents/default/skill-bindings', { expectedRevision: '1'.repeat(64), skillId: id, revision: item.revision }],
    ['DELETE', '/api/agents/default/skill-bindings/' + id, { expectedRevision: '2'.repeat(64) }],
    ['POST', '/api/agents/default/skill-bindings', { expectedRevision: '3'.repeat(64), skillId: id, revision: item.revision }],
    ['PUT', '/api/agents/default/cocell-skill', { expectedRevision: '4'.repeat(64), coCellSkillEnabled: false }],
  ]);
  expect(ui.calls.filter(call => call.method !== 'GET' && call.path.startsWith('/api/projects'))).toEqual([]);
});

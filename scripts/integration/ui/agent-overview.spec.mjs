import { test, expect } from './fixture.mjs';

const agentsPath = '/api/agents';
const agentPath = `${agentsPath}/default`;
const filesPath = `${agentPath}/files`;
const bindingsPath = `${agentPath}/skill-bindings`;
const oldRevision = 'a'.repeat(64);
const latestRevision = 'b'.repeat(64);
const extraRevision = 'c'.repeat(64);
const agentRevision = 'd'.repeat(64);
const fileVersion = 'e'.repeat(64);
const docPath = 'docs/guide.md';
const reviewId = 'review:local+1';
const reviewPath = `/api/skills/${encodeURIComponent(reviewId)}`;
const updated = 'Agent 已更新；项目重建 Sandbox 后生效';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const region = (page, name) => page.getByRole('region', { name, exact: true });
const mutations = calls => calls.filter(call => call.method !== 'GET');
// The app refreshes the project index even while the Agent editor is open.
const projectRuntimeCalls = calls => calls.filter(({ method, path }) =>
  /^\/api\/(?:projects|sandboxes)(?:\/|$)/.test(path) && (method !== 'GET' || path !== '/api/projects'));

async function mockAgents(page, ui) {
  const review = {
    id: reviewId, name: 'review', description: '检查代码变更', source: { kind: 'local' },
    createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  const search = { ...review, id: 'search', name: 'search', description: '查找项目文档', revision: extraRevision };
  const catalog = [
    { ...review, revision: latestRevision }, search,
    { ...search, id: 'builtin:cell-tools', name: 'cell-tools', source: { kind: 'builtin' } },
  ];
  const profiles = new Map([
    ['default', {
      id: 'default', name: '默认 Agent', description: '面向研发的 Agent', revision: agentRevision,
      skills: [{ skillId: review.id, name: review.name, description: review.description, source: review.source,
        revision: oldRevision, latestRevision, updateAvailable: true }],
      coCellSkillEnabled: true, remoteSkills: [],
      harnesses: { codex: { endpoint: 'https://codex.example/v1', model: 'codex-model', hasCredential: true } },
    }],
    ['other-agent', {
      id: 'other-agent', name: '运维 Agent', description: '', revision: agentRevision,
      skills: [], remoteSkills: [], coCellSkillEnabled: true,
    }],
  ]);
  ui.projects.get('other').agentProfileId = 'other-agent';
  const files = new Map([
    ['AGENTS.md', { content: '# 团队规则\n先运行检查，再提交变更。', version: fileVersion }],
    [docPath, { content: '# 项目手册', version: fileVersion }],
  ]);
  const calls = [];
  let sequence = 0;
  let rejectBinding = false;
  const nextRevision = () => (++sequence).toString(16).padStart(64, '0');
  await page.route(/\/api\/(?:agents|skills)(?:[/?]|$)/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname: path } = url;
    const method = request.method();
    const body = request.postDataJSON();
    const reply = (json, status = 200) => route.fulfill({ status, json });
    calls.push({ method, path, query: Object.fromEntries(url.searchParams), body });
    if (path === '/api/skills' && method === 'GET') return reply(catalog);
    if (path === reviewPath && method === 'GET') {
      return reply({ ...review, revision: url.searchParams.get('revision') ?? latestRevision,
        files: [{ path: 'SKILL.md', size: 30, editable: true, executable: false }] });
    }
    if (path === `${reviewPath}/files/content` && method === 'GET') {
      return reply({ path: 'SKILL.md', content: url.searchParams.get('revision') === oldRevision ? '# 已固定的旧说明' : '# 目录中的最新说明' });
    }
    if (path === agentsPath && method === 'GET') return reply([...profiles.values()]);
    if (path === agentsPath && method === 'POST') {
      const source = profiles.get(body.copyFrom);
      const profile = { id: 'copied-agent', name: body.name, description: body.description,
        revision: nextRevision(), coCellSkillEnabled: body.coCellSkillEnabled,
        skills: source?.skills ?? [], remoteSkills: [], harnesses: body.harnesses };
      profiles.set(profile.id, profile);
      return reply(profile, 201);
    }
    const profile = profiles.get(path.split('/')[3]);
    if (path.endsWith('/files') && method === 'GET') {
      const entries = profile.id === 'other-agent' ? [] : [...files];
      return reply({ files: entries.map(([path, { content, version }]) => ({
        path, version, size: Buffer.byteLength(content), updatedAt: '2026-01-01', editable: true,
      })) });
    }
    if (path.endsWith('/files/content') && method === 'GET') {
      const file = url.searchParams.get('path');
      return files.has(file) ? reply({ path: file, ...files.get(file) }) : reply({ error: '文件不存在' }, 404);
    }
    if (path === filesPath && (method === 'PUT' || method === 'POST')) {
      if (method === 'PUT' && files.get(body.path)?.version !== body.version) return reply({ error: '文件已被修改，请重新加载后再保存' }, 409);
      const file = { content: body.content, version: nextRevision() };
      files.set(body.path, file);
      profile.revision = nextRevision();
      return reply({ path: body.path, ...file }, method === 'POST' ? 201 : 200);
    }
    if (path === `${agentPath}/cocell-skill` || path.startsWith(bindingsPath)) {
      if (rejectBinding || body.expectedRevision !== profile.revision) return reply({ error: 'Agent 已修改，请刷新后重试' }, 409);
      if (path === `${agentPath}/cocell-skill` && method === 'PUT') {
        profile.coCellSkillEnabled = body.coCellSkillEnabled;
      } else if (path === bindingsPath && method === 'POST') {
        const skill = catalog.find(skill => skill.id === body.skillId);
        const revision = body.revision ?? skill.revision;
        profile.skills.push({ skillId: skill.id, name: skill.name, description: skill.description,
          source: skill.source, revision, latestRevision: skill.revision, updateAvailable: revision !== skill.revision });
      } else if (path === `${bindingsPath}/${encodeURIComponent(reviewId)}` && method === 'PUT') {
        const binding = profile.skills.find(skill => skill.skillId === reviewId);
        Object.assign(binding, { revision: latestRevision, updateAvailable: false });
      } else if (method === 'DELETE') {
        profile.skills = profile.skills.filter(skill => skill.skillId !== decodeURIComponent(path.split('/').at(-1)));
      } else return reply({ error: `Unexpected ${method} ${path}` }, 500);
      profile.revision = nextRevision();
      return reply(profile);
    }
    return reply({ error: `Unexpected ${method} ${path}` }, 500);
  });
  return {
    calls, files, profiles,
    rejectBindings() { rejectBinding = true; },
    allowBindings() { rejectBinding = false; profiles.get('default').revision = nextRevision(); },
  };
}

async function open(page) {
  await page.goto('/#files');
  await expect(page.getByRole('heading', { name: 'Agent 管理', exact: true })).toBeVisible();
}

test('Agent overview places ordered sections in one bordered sheet with a plain selector', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  await open(page);
  await expect(button(region(page, 'Agent 列表'), '默认 Agent')).toHaveAttribute('aria-current', 'true');
  await expect(button(region(page, 'Agent 列表'), '运维 Agent')).toBeVisible();
  const overview = region(page, 'Agent 概览');
  await expect(region(overview, '参考文档')).toContainText(docPath);
  const structure = await page.evaluate(() => {
    const bordered = element => parseFloat(getComputedStyle(element).borderLeftWidth) > 0;
    const sheet = document.querySelector('[aria-label="Agent 概览"]');
    const selector = document.querySelector('[aria-label="Agent 列表"]');
    return { sheet: bordered(sheet), selector: bordered(selector),
      display: getComputedStyle(sheet).display,
      sections: [...sheet.children].map(element => [element.getAttribute('aria-label'), bordered(element)]) };
  });
  expect(structure).toEqual({ sheet: true, selector: false, display: 'block',
    sections: [[null, false], ['运行配置', false], ['AGENTS.md', false], ['Skills', false],
      ['参考文档', false], ['使用项目', false]] });
  await expect(button(page, '编辑规则与文档')).toHaveCount(0);
  await expect(button(overview, '编辑 Agent')).toBeVisible();
  await expect(button(region(overview, 'AGENTS.md'), '编辑 AGENTS.md')).toBeVisible();
  await expect(overview.getByRole('heading', { name: '默认 Agent', exact: true })).toBeVisible();
  await expect(overview.getByText('面向研发的 Agent', { exact: true })).toBeVisible();
  await expect(region(overview, '使用项目')).toContainText('暂停项目');
  await expect(region(overview, '使用项目')).not.toContainText('另一个项目');
  await expect(region(overview, 'AGENTS.md')).toContainText('先运行检查，再提交变更。');
  const skillRows = region(overview, 'Skills').getByRole('listitem');
  await expect(skillRows).toHaveCount(2);
  const review = skillRows.filter({ hasText: 'review' });
  await expect(button(review, '查看固定版本')).toBeVisible();
  await expect(review.getByRole('link', { name: '编辑 Skill' })).toHaveAttribute('href', `#skills?skill=${encodeURIComponent(reviewId)}&edit=1`);
  await expect(button(review, '移除')).toBeVisible();
  await expect(skillRows.filter({ hasText: 'CoCell Skill' })).toContainText('已启用');
  const doc = region(overview, '参考文档').getByRole('listitem').filter({ hasText: docPath });
  await expect(button(doc, `编辑 ${docPath}`)).toBeVisible();
  const runtime = region(overview, '运行配置');
  const codex = runtime.getByRole('listitem').filter({ hasText: 'Codex' });
  const claude = runtime.getByRole('listitem').filter({ hasText: 'Claude Code' });
  await expect(codex).toContainText('codex-model');
  await expect(button(codex, '编辑 Codex')).toBeVisible();
  await expect(claude).toContainText('未配置');
  await expect(button(claude, '编辑 Claude Code')).toBeVisible();
  await expect(region(page, '文件编辑器')).toHaveCount(0);
  await expect(page.locator('main textarea')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Agent 名称' })).toHaveCount(0);
  await button(region(page, 'Agent 列表'), '运维 Agent').click();
  await expect(overview.getByRole('heading', { name: '运维 Agent', exact: true })).toBeVisible();
  await expect(region(overview, '使用项目')).toContainText('另一个项目');
  await expect(region(overview, 'AGENTS.md')).toContainText('暂无 AGENTS.md');
  await expect(region(overview, 'Skills').getByRole('listitem')).toHaveCount(1);
  await expect(region(overview, 'Skills').getByRole('listitem')).toContainText('CoCell Skill');
  await expect(region(overview, '参考文档')).toHaveCount(0);
  await button(overview, '新建文档').click();
  const editor = region(page, '文件编辑器');
  await expect(editor.getByLabel('文件路径', { exact: false })).toHaveValue('docs/');
  await expect(button(editor, '创建文件')).toBeDisabled();
  await button(page, '返回概览').click();
  await button(region(overview, 'AGENTS.md'), '新建 AGENTS.md').click();
  await expect(editor.getByLabel('文件路径', { exact: false })).toHaveValue('AGENTS.md');
  await button(page, '返回概览').click();
  await expect(overview).toBeVisible();
  expect(mutations(control.calls)).toEqual([]);
});

test('Agent overview binds latest, reads the pinned revision, updates and removes only on request', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  await open(page);
  const skills = region(page, 'Skills');
  await expect(skills.getByText('aaaaaaaa', { exact: true })).toBeVisible();
  await expect(skills.getByText('有可用更新', { exact: true })).toBeVisible();
  await expect(region(page, '使用项目')).toContainText('暂停项目');
  const runtimeCalls = ui.calls.length;
  await button(skills, '查看固定版本').click();
  const pinned = region(skills, 'Skill 固定版本');
  await expect(pinned.getByText('# 已固定的旧说明', { exact: true })).toBeVisible();
  await expect(pinned.getByText('# 目录中的最新说明', { exact: true })).toHaveCount(0);
  const reads = control.calls.filter(call => call.path.startsWith(reviewPath));
  expect([...new Set(reads.map(call => call.path))]).toEqual([reviewPath, `${reviewPath}/files/content`]);
  for (const call of reads) {
    expect(call.query).toEqual(call.path.endsWith('/content') ? { revision: oldRevision, path: 'SKILL.md' } : { revision: oldRevision });
  }
  await button(pinned, '关闭').click();
  await button(skills, '添加 Skill').click();
  const select = skills.getByRole('combobox', { name: '选择 Skill', exact: true });
  await expect(select.locator('option')).toHaveText(['请选择', 'search']);
  await select.selectOption('search');
  expect(mutations(control.calls)).toEqual([]);
  await button(skills, '绑定').click();
  const search = skills.getByRole('listitem').filter({ hasText: 'search' });
  await expect(search.getByText('cccccccc', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: updated })).toBeVisible();
  await expect(skills.getByText('aaaaaaaa', { exact: true })).toBeVisible();
  expect(mutations(control.calls)[0]).toEqual({ method: 'POST', path: bindingsPath, query: {},
    body: { skillId: 'search', expectedRevision: agentRevision } });

  await button(skills, '更新到最新版本').click();
  await expect(skills.getByText('bbbbbbbb', { exact: true })).toBeVisible();
  await expect(skills.getByText('有可用更新', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: updated })).toBeVisible();
  page.once('dialog', dialog => dialog.dismiss());
  await button(search, '移除').click();
  await expect(search).toBeVisible();
  expect(mutations(control.calls)).toHaveLength(2);
  page.once('dialog', dialog => dialog.accept());
  await button(search, '移除').click();
  await expect(search).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: updated })).toBeVisible();
  expect(mutations(control.calls).slice(1)).toEqual([
    { method: 'PUT', path: `${bindingsPath}/${encodeURIComponent(reviewId)}`, body: { expectedRevision: '1'.padStart(64, '0') }, query: {} },
    { method: 'DELETE', path: `${bindingsPath}/search`, body: { expectedRevision: '2'.padStart(64, '0') }, query: {} },
  ]);
  expect(projectRuntimeCalls(ui.calls.slice(runtimeCalls))).toEqual([]);
});

test('Agent overview requires an explicit refresh after a stale binding change', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  await open(page);
  const skills = region(page, 'Skills');
  control.rejectBindings();
  await button(skills, '更新到最新版本').click();
  await expect(page.getByRole('alert')).toContainText('Agent 已修改');
  await expect(skills.getByText('aaaaaaaa', { exact: true })).toBeVisible();
  expect(mutations(control.calls)).toHaveLength(1);
  control.allowBindings();
  await button(page, '刷新').click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(mutations(control.calls)).toHaveLength(1);
  await button(skills, '更新到最新版本').click();
  await expect(skills.getByText('bbbbbbbb', { exact: true })).toBeVisible();
  expect(mutations(control.calls)[1].body).toEqual({ expectedRevision: '1'.padStart(64, '0') });
});

test('Agent overview toggles CoCell independently and copies the old pinned Skill', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  await open(page);
  const builtIn = region(page, 'Skills').getByRole('listitem').filter({ hasText: 'CoCell Skill' });
  await button(builtIn, '禁用 CoCell Skill').click();
  await expect(builtIn).toContainText('已禁用');
  await expect(page.getByRole('status').filter({ hasText: updated })).toBeVisible();
  await button(builtIn, '启用 CoCell Skill').click();
  await expect(builtIn).toContainText('已启用');
  await button(builtIn, '禁用 CoCell Skill').click();
  await expect(builtIn).toContainText('已禁用');
  await button(page, '新建 Agent').click();
  const toggle = page.getByRole('checkbox', { name: 'CoCell Skill', exact: true });
  await expect(toggle).toBeChecked();
  await page.getByRole('checkbox', { name: /复制「默认 Agent」/ }).check();
  await expect(toggle).not.toBeChecked();
  await page.getByLabel('Agent 名称', { exact: true }).fill('复制的 Agent');
  await page.getByLabel('启用 Codex', { exact: true }).check();
  await page.getByLabel('Codex Endpoint', { exact: true }).fill('https://codex.example/v1');
  await page.getByLabel('手动添加 Codex 模型', { exact: true }).fill('codex-model');
  await page.getByLabel('手动添加 Codex 模型', { exact: true }).press('Enter');
  await button(page, '保存').click();
  await expect(region(page, 'Agent 概览').getByRole('heading', { name: '复制的 Agent', exact: true })).toBeVisible();
  await expect(region(page, 'Skills').getByText('aaaaaaaa', { exact: true })).toBeVisible();
  await expect(builtIn).toContainText('已禁用');
  expect(mutations(control.calls).map(({ method, path, body }) => ({ method, path, body }))).toEqual([
    { method: 'PUT', path: `${agentPath}/cocell-skill`, body: { coCellSkillEnabled: false, expectedRevision: agentRevision } },
    { method: 'PUT', path: `${agentPath}/cocell-skill`, body: { coCellSkillEnabled: true, expectedRevision: '1'.padStart(64, '0') } },
    { method: 'PUT', path: `${agentPath}/cocell-skill`, body: { coCellSkillEnabled: false, expectedRevision: '2'.padStart(64, '0') } },
    { method: 'POST', path: agentsPath, body: { name: '复制的 Agent', description: '', copyFrom: 'default', coCellSkillEnabled: false,
      harnesses: { codex: { endpoint: 'https://codex.example/v1', model: 'codex-model', models: ['codex-model'] } } } },
  ]);
  expect(ui.calls.filter(call => call.method !== 'GET' && /^\/api\/(?:projects|sandboxes)(?:\/|$)/.test(call.path))).toEqual([]);
});

test('Agent overview opens AGENTS and docs editing explicitly and retains conflicts and unsaved drafts', async ({ page, ui }, testInfo) => {
  const control = await mockAgents(page, ui);
  await page.clock.install();
  await open(page);
  const runtimeCalls = ui.calls.length;
  await button(region(page, 'AGENTS.md'), '编辑 AGENTS.md').click();
  const editor = region(page, '文件编辑器');
  const content = editor.getByLabel('文件内容', { exact: false });
  await expect(content).toHaveValue('# 团队规则\n先运行检查，再提交变更。');
  await expect(button(page, '新建 skill')).toHaveCount(0);
  await expect(button(page, '导入 GitHub skill')).toHaveCount(0);
  await content.fill('# 未保存草稿');
  const projectReads = ui.count('GET', '/api/projects');
  await page.clock.fastForward(10_000);
  await expect.poll(() => ui.count('GET', '/api/projects')).toBeGreaterThan(projectReads);
  await expect(content).toHaveValue('# 未保存草稿');
  page.once('dialog', dialog => dialog.dismiss());
  await button(region(page, 'Agent 列表'), '运维 Agent').click();
  await expect(content).toHaveValue('# 未保存草稿');
  page.once('dialog', dialog => dialog.dismiss());
  await button(page, '返回概览').click();
  await expect(content).toHaveValue('# 未保存草稿');
  if (testInfo.project.name === 'ui-mobile') await button(page, '打开导航').click();
  page.once('dialog', dialog => dialog.dismiss());
  await button(page.locator('.sidebar'), 'Skill 管理').click();
  await expect(page).toHaveURL(/#files$/);
  await expect(content).toHaveValue('# 未保存草稿');
  if (testInfo.project.name === 'ui-mobile') await button(page.locator('.sidebar'), 'Agent 管理').click();

  control.files.set('AGENTS.md', { content: '# 其他人保存的规则', version: latestRevision });
  await button(editor, '保存修改').click();
  await expect(page.getByRole('alert')).toContainText('文件已被修改');
  await expect(content).toHaveValue('# 未保存草稿');
  page.once('dialog', dialog => dialog.dismiss());
  await button(page, '重新加载最新版本').click();
  await expect(content).toHaveValue('# 未保存草稿');
  page.once('dialog', dialog => dialog.accept());
  await button(page, '重新加载最新版本').click();
  await expect(content).toHaveValue('# 其他人保存的规则');
  await content.fill('# 已更新团队规则');
  await button(editor, '保存修改').click();
  await expect(page.getByRole('status').filter({ hasText: '已保存 AGENTS.md' })).toBeVisible();
  await button(page, '新建文件').click();
  await editor.getByLabel('文件路径', { exact: false }).fill('docs/new.md');
  await content.fill('# 新参考文档');
  await button(editor, '创建文件').click();
  await expect(page.getByRole('status').filter({ hasText: '已保存 docs/new.md' })).toBeVisible();
  await button(page, '返回概览').click();
  await expect(region(page, 'AGENTS.md')).toContainText('# 已更新团队规则');
  await expect(region(page, '参考文档')).toContainText('docs/new.md');
  await expect(editor).toHaveCount(0);
  await button(region(page, '参考文档'), `编辑 ${docPath}`).click();
  await expect(content).toHaveValue('# 项目手册');
  await button(page, '返回概览').click();
  expect(mutations(control.calls)).toEqual([
    { method: 'PUT', path: filesPath, query: {}, body: { path: 'AGENTS.md', content: '# 未保存草稿', version: fileVersion } },
    { method: 'PUT', path: filesPath, query: {}, body: { path: 'AGENTS.md', content: '# 已更新团队规则', version: latestRevision } },
    { method: 'POST', path: filesPath, query: {}, body: { path: 'docs/new.md', content: '# 新参考文档' } },
  ]);
  expect(projectRuntimeCalls(ui.calls.slice(runtimeCalls))).toEqual([]);
});

test('Agent overview and secondary editors stay usable at 320px', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  const longName = 'x'.repeat(100);
  control.profiles.get('default').name = longName;
  control.files.set('AGENTS.md', { content: 'w'.repeat(2048), version: fileVersion });
  const path = `docs/${'x'.repeat(248)}.md`;
  control.files.set(path, { content: 'w'.repeat(2048), version: fileVersion });
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page);
  const noOverflow = () => page.evaluate(() => [...document.querySelectorAll('html, body, main, main section, main form')]
    .every(element => element.scrollWidth <= element.clientWidth + 1));
  await expect(button(region(page, 'Agent 列表'), longName)).toBeVisible();
  await expect(region(page, '参考文档')).toContainText(path);
  await expect.poll(noOverflow).toBe(true);
  await button(region(page, 'Skills'), '添加 Skill').click();
  await expect(page.getByRole('combobox', { name: '选择 Skill', exact: true })).toBeEnabled();
  await expect.poll(noOverflow).toBe(true);
  await button(page, '编辑 Agent').click();
  await expect(page.getByLabel('Agent 名称', { exact: true })).toHaveValue(longName);
  await expect.poll(noOverflow).toBe(true);
  await button(page, '取消').click();
  await button(page, '编辑 Codex').click();
  await expect(page.getByRole('radio', { name: '设为默认模型：codex-model', exact: true })).toBeChecked();
  await expect.poll(noOverflow).toBe(true);
  await button(page, '取消').click();
  await button(region(page, '参考文档'), `编辑 ${path}`).click();
  await expect(region(page, '文件编辑器').getByLabel('文件内容', { exact: false })).toBeEditable();
  await expect.poll(noOverflow).toBe(true);
});

test('Agent overview sends Skill editing to the latest library version without changing the pinned binding', async ({ page, ui }) => {
  const control = await mockAgents(page, ui);
  await open(page);
  const runtimeCalls = ui.calls.length;
  await region(page, 'Skills').getByRole('link', { name: '编辑 Skill' }).click();
  await expect(page).toHaveURL(url => url.hash === `#skills?skill=${encodeURIComponent(reviewId)}&edit=1`);
  await expect(page.getByRole('form', { name: '编辑 Skill' }).getByLabel('使用说明')).toHaveValue('# 目录中的最新说明');
  await button(page, '取消').click();
  await page.goBack();
  await expect(region(page, 'Skills').getByText('aaaaaaaa', { exact: true })).toBeVisible();
  expect(mutations(control.calls)).toEqual([]);
  expect(projectRuntimeCalls(ui.calls.slice(runtimeCalls))).toEqual([]);
});

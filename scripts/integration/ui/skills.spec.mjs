import { parse } from 'yaml';
import { test, expect } from './fixture.mjs';

const base = '/api/skills';
const now = '2026-01-01T00:00:00Z';
const oldRevision = 'a'.repeat(64);
const localId = '00000000-0000-4000-8000-000000000010';
const builtinId = 'builtin:cell-tools';
const uploadId = '00000000-0000-4000-8000-000000000011';
const replacementUploadId = '00000000-0000-4000-8000-000000000012';
const readme = '---\nname: local-tools\ndescription: Local package\nlicense: MIT\n---\n# Package instructions\n';
const file = (path, content, { editable = true, executable = false } = {}) =>
  ({ path, content, size: Buffer.byteLength(content ?? '\0'), editable, executable });

function skill(id, name, { description = 'Local package', revision = oldRevision, source = { kind: 'local' } } = {}) {
  return { id, name, description, revision, source, createdAt: now, updatedAt: now };
}

async function mockLibrary(page) {
  const local = skill(localId, 'local-tools');
  const builtin = skill(builtinId, 'cell-tools', { description: 'CoCell 自带工具', revision: 'b'.repeat(64), source: { kind: 'builtin' } });
  const library = new Map([
    [builtinId, { summary: builtin, files: [file('SKILL.md', '# Built-in instructions', { editable: false })] }],
    [localId, { summary: local, files: [
      file('SKILL.md', readme), file('scripts/run.sh', '#!/bin/sh\necho original\n', { executable: true }),
      file('assets/logo.bin', null, { editable: false }),
    ] }],
  ]);
  const agent = { id: 'agent-1', name: '构建 Agent', description: '', revision: '9'.repeat(64), remoteSkills: [],
    coCellSkillEnabled: true };
  const calls = [];
  const unrelated = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if ((path.startsWith('/api/agents') && method !== 'GET') ||
      (path.startsWith('/api/projects') && (path !== '/api/projects' || method !== 'GET')) ||
      path.startsWith('/api/sandboxes')) unrelated.push(path);
  });
  const control = { calls, library, unrelated, fail: new Map(), hold: new Map() };
  let change = 0;
  const receipts = new Set();
  const nextRevision = () => String(++change).repeat(64);
  await page.route('**/api/agents', route => {
    const current = library.get(localId).summary;
    calls.push({ method: route.request().method(), path: '/api/agents' });
    return route.fulfill({ json: [
      { ...agent, skills: [{ skillId: localId, revision: oldRevision, latestRevision: current.revision,
        name: local.name, description: local.description, source: local.source, updateAvailable: oldRevision !== current.revision }] },
      { ...agent, id: 'agent-2', name: '禁用内置的 Agent', coCellSkillEnabled: false, skills: [] },
    ] });
  });
  await page.route(/\/api\/(?:skills(?:[/?]|$)|skill-imports$)/, async route => {
    const request = route.request();
    const { pathname: path, searchParams } = new URL(request.url());
    const method = request.method();
    const upload = path === '/api/skill-imports';
    const body = upload ? request.postData() : request.postDataJSON();
    calls.push({ method, path, body, ...(upload ? { contentType: request.headers()['content-type'] } : {}) });
    const key = `${method} ${path}`;
    let reply = (json, status = 200) => route.fulfill({ status, json });
    if (control.hold.has(key)) {
      const hold = control.hold.get(key);
      const fulfill = reply;
      reply = (json, status) => hold(fulfill, json, status);
    }
    const failure = control.fail.get(key);
    if (failure) return reply({ error: failure }, 503);
    if (upload && method === 'POST') {
      const importId = receipts.size ? replacementUploadId : uploadId;
      receipts.add(importId);
      return reply({ importId, sha256: 'f'.repeat(64) }, 201);
    }
    if (path === base && method === 'GET') return reply([...library.values()].map(value => value.summary));

    const [, , , encodedId, branch, action] = path.split('/');
    const id = decodeURIComponent(encodedId ?? '');
    const existing = library.get(id);
    if (method === 'POST') {
      const github = id === 'github';
      const zip = id === 'import-zip';
      const target = zip && body.skillId ? library.get(body.skillId) : undefined;
      if (zip && !receipts.has(body.importId)) return reply({ error: '上传记录不存在' }, 404);
      if (target && target.summary.revision !== body.expectedRevision) return reply({ error: '版本冲突' }, 409);
      const source = github ? { kind: 'github', repository: body.repository, directory: body.directory, ref: body.ref || 'HEAD',
        commit: 'f'.repeat(40) } : { kind: 'local' };
      const summary = skill(target?.summary.id ?? (github ? 'github-entry' : zip ? body.importId : 'new-local'), body.name, {
        description: github ? 'GitHub package' : body.description, revision: nextRevision(), source,
      });
      library.set(summary.id, { summary, files: [
        file('SKILL.md', body.content ?? '# Imported instructions', { editable: !github }),
        ...(zip ? [file('assets/zipped.bin', null, { editable: false })] : []),
      ] });
      return reply(summary, target ? 200 : 201);
    }
    if (!existing) return reply({ error: 'Skill 不存在' }, 404);
    if (method === 'GET') {
      const revision = searchParams.get('revision');
      if (revision && revision !== existing.summary.revision) return reply({ error: 'Skill 版本不存在' }, 404);
      if (branch === 'files' && action === 'content') {
        const selected = existing.files.find(item => item.path === searchParams.get('path'));
        if (!selected) return reply({ error: 'Skill 文件不存在' }, 404);
        if (selected.content === null) return reply({ error: '仅支持读取 UTF-8 文本文件' }, 415);
        return reply({ path: selected.path, content: selected.content });
      }
      return reply({ ...existing.summary, files: existing.files.map(({ content, ...metadata }) => metadata) });
    }
    if (body.expectedRevision !== existing.summary.revision) return reply({ error: '版本冲突' }, 409);
    if (existing.summary.source.kind === 'builtin') return reply({ error: '内置 Skill 由 Harness 管理' }, 403);
    if (!branch && method === 'DELETE') {
      if (id === localId) return reply({ error: 'Skill 正被 Agent 使用' }, 409);
      library.delete(id);
      return reply({ ok: true });
    }
    if (!branch && method === 'PATCH') {
      Object.assign(existing.summary, { name: body.name, description: body.description });
      existing.files[0] = file('SKILL.md', body.content, { executable: existing.files[0].executable });
    } else if (branch === 'github' && method === 'PUT') {
      existing.summary.source = { ...existing.summary.source, ref: body.ref || 'HEAD', commit: 'e'.repeat(40) };
    } else if (branch === 'files') {
      const previous = existing.files.find(item => item.path === body.path);
      if (body.path === 'SKILL.md' || previous?.editable === false) return reply({ error: '文件不可直接修改' }, 415);
      existing.files = existing.files.filter(item => item.path !== body.path);
      if (method === 'PUT') existing.files.push(file(body.path, body.content, { executable: previous?.executable }));
    } else return reply({ error: `Unexpected Skill API request ${key}` }, 500);
    existing.summary.revision = nextRevision();
    return reply(existing.summary);
  });
  return control;
}

const button = (page, name) => page.getByRole('button', { name, exact: true });
const skillList = page => page.getByRole('region', { name: 'Skill 列表' });
const detail = page => page.getByRole('region', { name: 'Skill 详情' });
const mutations = control => control.calls.filter(call => call.method !== 'GET');
const open = async page => {
  await page.goto('/#skills');
  await expect(page.getByRole('heading', { name: 'Skill 管理', exact: true })).toBeVisible({ timeout: 5000 });
};
const select = async (page, name) => {
  await button(skillList(page), name).click();
  await expect(detail(page).getByRole('heading', { name, exact: true })).toBeVisible();
};
const confirmMutation = page => page.once('dialog', dialog => dialog.accept());
const frontmatter = content => parse(content.match(/^---\n([\s\S]*?)\n---\n/)[1]);

test('Skill 管理 sidebar, search and read-only package detail', async ({ page, ui }, testInfo) => {
  const control = await mockLibrary(page);
  await page.goto('/#sandboxes');
  if (testInfo.project.name === 'ui-mobile') await button(page, '打开导航').click();
  const sidebar = page.locator('.sidebar');
  await button(sidebar, 'Skill 管理').click({ timeout: 5000 });
  await expect(page).toHaveURL(/#skills$/);
  const management = sidebar.locator('button.sandbox-nav').filter({ hasText: /^(Skill|Agent) 管理$/ });
  await expect(management).toHaveText(['Skill 管理', 'Agent 管理']);
  const search = page.getByRole('searchbox', { name: '搜索 Skill' });
  await search.fill('LOCAL PACKAGE');
  await expect(button(skillList(page), 'cell-tools')).toHaveCount(0);
  await select(page, 'local-tools');
  await expect(detail(page).getByText('本地', { exact: true })).toBeVisible();
  await expect(detail(page).getByText(oldRevision.slice(0, 8), { exact: true }).first()).toBeVisible();
  await expect(detail(page).getByText('Local package', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('构建 Agent', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('有可用更新')).toHaveCount(0);
  await expect(detail(page).locator('textarea')).toHaveCount(0);
  await button(detail(page), 'scripts/run.sh').click();
  await expect(detail(page).getByText('echo original', { exact: false })).toBeVisible();
  await expect(detail(page).getByText('可执行', { exact: true })).toBeVisible();
  await button(detail(page), 'assets/logo.bin').click();
  await expect(detail(page).getByText('仅支持读取 UTF-8 文本文件')).toBeVisible();
  await expect(button(detail(page), '编辑文件')).toHaveCount(0);
  await expect(detail(page).locator('textarea')).toHaveCount(0);
  expect(control.calls.some(call => call.path === '/api/agents')).toBe(true);
  expect(mutations(control)).toEqual([]);
});

test('Skill 管理 built-in package is read-only and uses the CoCell Agent flag', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  await open(page);
  await select(page, 'cell-tools');
  await expect(detail(page).getByText('CoCell 内置', { exact: true }).first()).toBeVisible();
  await expect(detail(page).getByText('构建 Agent', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('禁用内置的 Agent')).toHaveCount(0);
  await expect(detail(page).getByText('有可用更新')).toHaveCount(0);
  for (const action of ['编辑 Skill', '删除 Skill', '添加文本文件', 'ZIP 更新包', '更新 GitHub 版本']) {
    const candidate = button(detail(page), action);
    if (await candidate.count()) await expect(candidate).toBeDisabled();
  }
  await button(detail(page), 'SKILL.md').click();
  await expect(detail(page).getByText('# Built-in instructions', { exact: true })).toBeVisible();
  await expect(detail(page).locator('textarea')).toHaveCount(0);
  expect(mutations(control)).toEqual([]);
});

test('Skill 管理 follows local edit links and keeps read-only links and non-local packages out of the editor', async ({ page }) => {
  const control = await mockLibrary(page);
  const remoteId = 'github:remote+tools';
  control.library.set(remoteId, {
    summary: skill(remoteId, 'remote-tools', { source: { kind: 'github', repository: 'https://github.com/example/tools',
      directory: '', ref: 'main', commit: 'f'.repeat(40) } }),
    files: [file('SKILL.md', '# Remote instructions', { editable: false })],
  });
  const hash = (id, edit = false) => `#skills?skill=${encodeURIComponent(id)}${edit ? '&edit=1' : ''}`;
  const editor = page.getByRole('form', { name: '编辑 Skill' });
  await page.goto('/' + hash(localId, true));
  await expect(editor.getByLabel('使用说明')).toHaveValue('# Package instructions\n');
  await expect(page).toHaveURL(url => url.hash === hash(localId, true));
  await button(editor, '取消').click();
  await expect(detail(page).getByRole('heading', { name: 'local-tools' })).toBeVisible();
  for (const [id, name, edit] of [[builtinId, 'cell-tools', true], [remoteId, 'remote-tools', true], [localId, 'local-tools', false]]) {
    await page.evaluate(value => { window.location.hash = value; }, hash(id, edit));
    await expect(detail(page).getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(editor).toHaveCount(0);
    await expect(page).toHaveURL(url => url.hash === hash(id, edit));
  }
  expect(mutations(control)).toEqual([]);
  expect(control.unrelated).toEqual([]);
});

test('Skill 管理 local create and edit keep SKILL.md in sync and show the bound revision', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  await open(page);
  await button(page, '新建 Skill').click();
  await page.getByLabel('Skill 名称').fill('new-tool');
  await page.getByRole('textbox', { name: '描述', exact: true }).fill('Review: #tag\nQuote "this"');
  await page.getByLabel('使用说明').fill('# New instructions\n');
  await button(page, '保存 Skill').click();
  await expect(detail(page).getByRole('heading', { name: 'new-tool', exact: true })).toBeVisible();
  const create = mutations(control)[0];
  expect(create).toMatchObject({ method: 'POST', path: base, body: { name: 'new-tool', description: 'Review: #tag\nQuote "this"' } });
  expect(frontmatter(create.body.content)).toEqual({ name: create.body.name, description: create.body.description });
  expect(create.body.content).toContain('# New instructions\n');
  await expect(detail(page).locator('textarea')).toHaveCount(0);

  await select(page, 'local-tools');
  await button(detail(page), '编辑 Skill').click();
  await expect(page.getByLabel('使用说明')).toHaveValue('# Package instructions\n');
  await page.getByLabel('Skill 名称').fill('renamed-tool');
  await page.getByRole('textbox', { name: '描述', exact: true }).fill('updated: # metadata');
  await button(page, '保存 Skill').click();
  await expect(detail(page).getByRole('heading', { name: 'renamed-tool', exact: true })).toBeVisible();
  const update = mutations(control)[1];
  expect(update).toMatchObject({ method: 'PATCH', path: `${base}/${localId}`, body: { expectedRevision: oldRevision } });
  expect(frontmatter(update.body.content)).toEqual({ name: 'renamed-tool', description: 'updated: # metadata', license: 'MIT' });
  await expect(detail(page).getByText('22222222', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('aaaaaaaa', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('有可用更新', { exact: true })).toBeVisible();
  expect(mutations(control)).toHaveLength(2);
  expect(control.unrelated).toEqual([]);
});

test('Skill 管理 adds, edits and deletes text files without changing executable metadata', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  const newPath = 'notes/example #1.md ';
  await open(page);
  await select(page, 'local-tools');
  await button(detail(page), '添加文本文件').click();
  await page.getByLabel('文件路径').fill(newPath);
  await page.getByLabel('文件内容').fill('# Example');
  await button(page, '保存文件').click();
  await button(detail(page), newPath.trimEnd()).click();
  await expect(detail(page).getByText('# Example', { exact: true })).toBeVisible();
  confirmMutation(page);
  await button(detail(page), '删除文件').click();
  await expect(button(detail(page), newPath.trimEnd())).toHaveCount(0);
  await button(detail(page), 'scripts/run.sh').click();
  await button(detail(page), '编辑文件').click();
  await page.getByLabel('文件内容').fill('#!/bin/sh\necho updated\n');
  await button(page, '保存文件').click();
  await button(detail(page), 'scripts/run.sh').click();
  await expect(detail(page).getByText('echo updated', { exact: false })).toBeVisible();
  await expect(detail(page).getByText('可执行', { exact: true })).toBeVisible();
  const path = `${base}/${localId}/files`;
  expect(mutations(control)).toEqual([
    { method: 'PUT', path, body: { path: newPath, content: '# Example', expectedRevision: oldRevision } },
    { method: 'DELETE', path, body: { path: newPath, expectedRevision: '1'.repeat(64) } },
    { method: 'PUT', path, body: { path: 'scripts/run.sh', content: '#!/bin/sh\necho updated\n', expectedRevision: '2'.repeat(64) } },
  ]);
  expect(control.unrelated).toEqual([]);
});

test('Skill 管理 imports and updates a GitHub package', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  await open(page);
  await button(page, '从 GitHub 导入').click();
  await page.getByLabel('Skill 名称').fill('github-tool');
  await page.getByLabel('GitHub 仓库').fill('https://github.com/example/tools');
  await page.getByLabel('仓库子目录').fill('packages/tool ');
  await page.getByLabel('Git 引用').fill('main');
  await button(page, '导入 GitHub Skill').click();
  await expect(detail(page).getByRole('heading', { name: 'github-tool' })).toBeVisible();
  await expect(detail(page).getByText('https://github.com/example/tools')).toBeVisible();
  await expect(detail(page).getByText('packages/tool', { exact: true })).toBeVisible();
  await button(detail(page), '更新 GitHub 版本').click();
  await expect(page.getByLabel('Git 引用')).toHaveValue('main');
  await page.getByLabel('Git 引用').fill('v2');
  await button(page, '更新 GitHub Skill').click();
  await expect(detail(page).getByText('v2', { exact: true })).toBeVisible();
  await expect(detail(page).getByText('eeeeeeee', { exact: true })).toBeVisible();
  expect(mutations(control)).toEqual([
    { method: 'POST', path: `${base}/github`, body: { name: 'github-tool', repository: 'https://github.com/example/tools', directory: 'packages/tool ', ref: 'main' } },
    { method: 'PUT', path: `${base}/github-entry/github`, body: { ref: 'v2', expectedRevision: '1'.repeat(64) } },
  ]);
});

test('Skill 管理 uploads ZIP before importing, recovers using the receipt and replaces local packages', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  const upload = 'POST /api/skill-imports';
  const complete = 'POST /api/skills/import-zip';
  const releases = new Map();
  for (const request of [upload, complete]) {
    control.hold.set(request, (fulfill, data, status) => new Promise((resolve, reject) => {
      releases.set(request, (override, code) => fulfill(override ?? data, code ?? status).then(resolve, reject));
    }));
  }
  const zip = { name: 'tool.zip', mimeType: 'application/zip', buffer: Buffer.from('zip test payload') };
  await open(page);
  await button(page, '从 ZIP 导入').click();
  await page.getByLabel('Skill 名称').fill('zip-tool');
  await page.getByLabel('ZIP 文件').setInputFiles(zip);
  await button(page, '导入 ZIP').click();
  await expect(page.getByRole('status').filter({ hasText: '正在上传 ZIP' })).toBeVisible();
  await expect(button(page, '导入 ZIP')).toBeDisabled();
  await expect.poll(() => releases.has(upload)).toBe(true);
  expect(mutations(control)).toHaveLength(1);
  expect(mutations(control)[0].contentType).toMatch(/^multipart\/form-data; boundary=/);
  expect(mutations(control)[0].body).toContain('name="file"; filename="tool.zip"');
  releases.get(upload)();
  await expect(page.getByRole('status').filter({ hasText: '正在导入 ZIP' })).toBeVisible();
  await expect.poll(() => releases.has(complete)).toBe(true);
  releases.get(complete)({ error: 'ZIP 导入暂时失败' }, 503);
  await expect(page.getByRole('alert')).toHaveText('ZIP 导入暂时失败');
  expect(mutations(control)).toHaveLength(2);
  control.hold.clear();
  await button(page, '导入 ZIP').click();
  await expect(detail(page).getByRole('heading', { name: 'zip-tool' })).toBeVisible();
  expect(mutations(control)[2]).toEqual(mutations(control)[1]);

  await select(page, 'local-tools');
  await button(detail(page), 'ZIP 更新包').click();
  await expect(page.getByLabel('Skill 名称')).toHaveValue('local-tools');
  await page.getByLabel('ZIP 文件').setInputFiles(zip);
  await button(page, '更新 ZIP 包').click();
  await expect(button(detail(page), 'assets/zipped.bin')).toBeVisible();
  await expect(button(detail(page), 'scripts/run.sh')).toHaveCount(0);
  expect(mutations(control).at(-1)).toEqual({ method: 'POST', path: `${base}/import-zip`, body: {
    importId: replacementUploadId, name: 'local-tools', description: 'Local package', skillId: localId, expectedRevision: oldRevision,
  } });
  expect(control.unrelated).toEqual([]);
});

test('Skill 管理 recovers load errors and keeps the server rejection for a bound delete visible', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  control.fail.set(`GET ${base}`, 'Skill 列表读取失败');
  const encodedPath = `${base}/${encodeURIComponent(localId)}`;
  control.fail.set(`GET ${encodedPath}`, 'Skill 详情读取失败');
  await open(page);
  await expect(page.getByRole('alert')).toHaveText('Skill 列表读取失败');
  control.fail.delete(`GET ${base}`);
  await button(page, '刷新').click();
  await button(skillList(page), 'local-tools').click();
  await expect(page.getByRole('alert')).toHaveText('Skill 详情读取失败');
  control.fail.delete(`GET ${encodedPath}`);
  await button(page, '重试详情').click();
  await expect(detail(page).getByRole('heading', { name: 'local-tools' })).toBeVisible();
  confirmMutation(page);
  await button(detail(page), '删除 Skill').click();
  await expect(page.getByRole('alert')).toHaveText('Skill 正被 Agent 使用');
  await expect(detail(page).getByRole('heading', { name: 'local-tools' })).toBeVisible();
  expect(mutations(control)).toEqual([{ method: 'DELETE', path: encodedPath, body: { expectedRevision: oldRevision } }]);
});

test('Skill 管理 stays usable at 320px with long names, paths and file contents', async ({ page, ui }) => {
  const control = await mockLibrary(page);
  const name = 'x'.repeat(64);
  const path = `guides/${'a'.repeat(248)}.md`;
  control.library.get(localId).summary.name = name;
  control.library.get(localId).files.push(file(path, 'w'.repeat(2048)));
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page);
  const noOverflow = () => page.evaluate(() => [...document.querySelectorAll('html, body, main, main section, main form')]
    .every(element => element.scrollWidth <= element.clientWidth + 1));
  await select(page, name);
  await expect.poll(noOverflow).toBe(true);
  await button(detail(page), path).click();
  await expect(detail(page).getByText('w'.repeat(2048), { exact: true })).toBeVisible();
  await expect.poll(noOverflow).toBe(true);
  await button(detail(page), '编辑文件').click();
  await expect(page.getByLabel('文件内容')).toBeEditable();
  await expect.poll(noOverflow).toBe(true);
  await button(page, '取消').click();
  await button(detail(page), 'ZIP 更新包').click();
  await expect(page.getByLabel('ZIP 文件')).toBeEnabled();
  await expect.poll(noOverflow).toBe(true);
});

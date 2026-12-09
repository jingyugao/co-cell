import { test, expect } from './fixture.mjs';

const base = '/api/projects/paused';
const now = '2026-01-01T00:00:00Z';
const catalogRevision = 'a'.repeat(64);
const nextRevision = 'b'.repeat(64);
const imageSelection = { imageId: 'default', imageName: '系统默认镜像', versionId: 'default' };
const backup = { createdAt: now, sizeBytes: 42 };
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const panel = (page, name) => page.getByRole('tabpanel', { name, exact: true });
const mutationPaths = ui => ui.calls.filter(call => call.method !== 'GET').map(call => call.path);

async function mount(page, ui, id = 'paused') {
  // Mount through Vite and the production hook while the management route is still unwired.
  await page.route('**/__project-detail-test', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>',
  }));
  await page.goto('/__project-detail-test');
  await page.evaluate(async props => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountProjectDetail } = await import('/scripts/integration/ui/project-detail-fixture.tsx');
    mountProjectDetail(document.getElementById('root'), props);
  }, { id, sessions: [...ui.sessions.values()], agents: [
    { id: 'default', name: '默认 Agent', revision: catalogRevision },
    { id: 'same-revision', name: '相同修订 Agent', revision: catalogRevision },
    { id: 'custom', name: '定制 Agent', revision: nextRevision },
  ] });
}

async function expectNoOverflow(page, selectedPanel) {
  expect(await selectedPanel.evaluate(element => {
    const main = element.closest('main');
    return [window.innerWidth, document.documentElement.scrollWidth, main.scrollWidth - main.clientWidth,
      element.scrollWidth - element.clientWidth];
  })).toEqual([320, 320, 0, 0]);
}

async function confirm(page, control, message, accept = true) {
  const dialogPromise = page.waitForEvent('dialog');
  const click = control.click();
  const dialog = await dialogPromise;
  const text = dialog.message();
  await (accept ? dialog.accept() : dialog.dismiss());
  await click;
  expect(text).toContain(message);
}

test('project detail overview and scoped sessions work with keyboard and touch at 320px', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const longName = '项目' + 'LongName'.repeat(20);
  const requirement = 'https://example.test/requirement/' + 'long-request'.repeat(18);
  Object.assign(ui.projects.get('paused'), { name: longName, type: 2, requirementUrl: requirement,
    requirementStatus: '需求评审', activeSessionId: 'old-session', latestBackup: backup });
  ui.sessions.get('second-session').archivedAt = now;
  ui.sessions.set('foreign', { ...ui.sessions.get('old-session'), id: 'foreign', projectId: 'other', title: '其他项目会话' });
  await mount(page, ui);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(longName);
  await expect(page.getByRole('tablist').getByRole('tab')).toHaveText(['概览', '会话', '配置', '备份与记录']);
  const overview = panel(page, '概览');
  await expect(overview.getByRole('link', { name: /飞书需求/ })).toHaveAttribute('href', requirement);
  await expect(overview.getByText('需求评审', { exact: true })).toBeVisible();
  await expect(overview.getByText('旧会话', { exact: true }).first()).toBeVisible();
  await expect(overview.getByText(/最新备份/)).toBeVisible();
  await expect(overview.getByRole('region', { name: '运行环境' }).getByText('已暂停', { exact: true })).toBeVisible();
  await expect(button(overview, '恢复运行')).toBeDisabled();
  await button(overview, '项目进展').click();
  await expect(page.getByLabel('打开目标')).toHaveText('file:paused:/home/agent/workspace/PROJECT_STATUS.md');
  await expectNoOverflow(page, overview);
  await tab(page, '概览').focus();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, '会话')).toBeFocused();
  await expect(tab(page, '会话')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '概览')).toHaveAttribute('tabindex', '-1');
  const sessions = panel(page, '会话');
  await expect(sessions.getByText('已归档', { exact: true })).toBeVisible();
  await expect(sessions.getByText('使用中', { exact: true })).toBeVisible();
  await expect(sessions.getByText('其他项目会话')).toHaveCount(0);
  await button(sessions, '同项目的另一个会话').click();
  await expect(page.getByLabel('打开目标')).toHaveText('session:second-session');
  await button(sessions, '旧会话').click();
  await expect(page.getByLabel('打开目标')).toHaveText('session:old-session');
  await button(sessions, '缺陷列表').click();
  await expect(page.getByLabel('打开目标')).toHaveText('defects:paused');
  await expectNoOverflow(page, sessions);
  await tab(page, '会话').focus();
  await page.keyboard.press('End');
  await expect(tab(page, '备份与记录')).toBeFocused();
  await expect(panel(page, '备份与记录')).toBeVisible();
  expect(mutationPaths(ui)).toEqual([]);
});

test('project detail Agent changes use PATCH and leave the installed revision visible at 320px', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const project = ui.projects.get('paused');
  project.agentInstallation = { agentId: 'default', revision: catalogRevision };
  project.sandbox.image = { reference: 'registry.example.test/' + 'long-image'.repeat(20), id: 'actual', version: 'v2',
    repoDigests: [], revisionId: 'box-revision-'.repeat(20) };
  await mount(page, ui);
  await tab(page, '配置').click();
  const configuration = panel(page, '配置');
  const agent = configuration.getByRole('combobox', { name: '项目 Agent' });
  await expect(agent).toHaveValue('default');
  await expect(configuration.getByText('有配置待应用')).toHaveCount(0);
  await expect(configuration.getByText('box-revision-'.repeat(20), { exact: true })).toBeVisible();
  await expect(configuration.getByText(project.workingDirectory, { exact: true })).toBeVisible();
  await agent.selectOption('same-revision');
  await expect(agent).toHaveValue('same-revision');
  await expect(configuration.getByText('有配置待应用')).toHaveCount(0);
  const patch = page.waitForRequest(request => request.method() === 'PATCH' && new URL(request.url()).pathname === base);
  await agent.selectOption('custom');
  expect((await patch).postDataJSON()).toEqual({ agentProfileId: 'custom' });
  await expect(configuration.getByText(catalogRevision, { exact: true })).toBeVisible();
  await expect(configuration.getByText(nextRevision, { exact: true })).toBeVisible();
  await expect(configuration.getByText('有配置待应用')).toBeVisible();
  await expectNoOverflow(page, configuration);
  expect(mutationPaths(ui)).toEqual([base, base]);
});

test('project detail records shows lifecycle and only opens browsable archives', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  Object.assign(ui.projects.get('paused'), { latestBackup: backup,
    lifecycleHistory: [{ id: 'released', action: 'released', at: now, sandboxId: 'prior-box' }],
    archiveVersions: [
      { id: 'latest', version: 2, label: '最新磁盘快照', createdAt: now, browsable: false, storageType: 'cellbox-volume' },
      { id: 'older', version: 1, label: '可浏览备份', createdAt: now, storageType: 'oss' },
    ],
  });
  await page.route('**/api/archives/latest/files?version=older', route => route.fulfill({ json: {
    entries: [{ name: 'README.md', path: 'README.md', type: 'file', size: 42 }], rootPrefix: '',
  } }));
  await mount(page, ui);
  await tab(page, '备份与记录').click();
  const records = panel(page, '备份与记录');
  await expect(records.getByText('prior-box')).toBeVisible();
  await expect(records.getByText('最新磁盘快照')).toBeVisible();
  await expect(records.getByRole('button', { name: /最新磁盘快照/ })).toHaveCount(0);
  await expectNoOverflow(page, records);
  await records.getByRole('button', { name: /可浏览备份/ }).click();
  await expect(page.getByText('README.md')).toBeVisible();
  await expect(page.getByRole('dialog', { name: '备份文件' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('README.md')).toHaveCount(0);
  await expect(records.getByRole('button', { name: /可浏览备份/ })).toBeFocused();
  expect(mutationPaths(ui)).toEqual([]);
});

test('project detail exposes state-specific actions and preserves recovery and release confirmation', async ({ page, ui }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const project = ui.projects.get('paused');
  Object.assign(project, { latestBackup: backup, imageSelection, sandboxMounts: [{ volumeId: 'disk', mountPath: '/workspace' }] });
  await mount(page, ui);
  const overview = panel(page, '概览');
  await expect(button(overview, '恢复运行')).toBeEnabled();
  await expect(button(overview, 'Checkpoint · 暂停')).toHaveCount(0);
  await tab(page, '备份与记录').click();
  await expect(button(panel(page, '备份与记录'), '磁盘备份')).toBeEnabled();
  await tab(page, '概览').click();
  const release = button(overview, '释放运行环境');
  await confirm(page, release, '保留项目、会话和挂载盘', false);
  expect(mutationPaths(ui)).toEqual([]);
  await confirm(page, release, '保留项目、会话和挂载盘');
  await tab(page, '配置').click();
  const configuration = panel(page, '配置');
  await expect(button(configuration, '新建 Sandbox')).toBeEnabled();
  await button(configuration, '选择恢复版本').click();
  await configuration.getByRole('combobox', { name: '恢复镜像版本' }).selectOption('default');
  const restore = button(configuration, '从备份恢复');
  const restoreRequest = page.waitForRequest(request => new URL(request.url()).pathname === `${base}/sandbox/restore`);
  await confirm(page, restore, '恢复会创建新的 Sandbox 和新的挂载盘，原挂载盘保留');
  expect((await restoreRequest).postDataJSON()).toEqual({ imageVersionId: 'default' });
  await expect.poll(() => ui.count('POST', `${base}/sandbox/restore`)).toBe(1);
  await ui.fail('paused', 'restore-failed-'.repeat(25));
  await expect(page.getByRole('alert')).toContainText('restore-failed');
  await expectNoOverflow(page, configuration);
  await button(configuration, '新建 Sandbox').click();
  await expect.poll(() => ui.count('POST', `${base}/sandbox/create`)).toBe(1);
  await ui.complete('paused');
  await expect(button(configuration, '新建 Sandbox')).toHaveCount(0);
  expect(mutationPaths(ui)).toEqual([`${base}/sandbox/release`, `${base}/sandbox/restore`, `${base}/sandbox/create`]);
});

test('project detail keeps resume timeline and requires refresh after an unconfirmed request', async ({ page, ui }) => {
  let resumes = 0;
  await page.route(`**${base}/sandbox/resume`, async route => {
    expect(route.request().method()).toBe('POST');
    resumes++;
    ui.projects.get('paused').sandboxOperation = { kind: 'resume', status: 'running', phase: '准备环境', updatedAt: now };
    await route.fulfill({ contentType: 'text/event-stream', body: `event: progress\ndata: ${JSON.stringify({
      sequence: 1, stage: 'accepted', at: now, elapsedMs: 5,
    })}\n\n` });
  });
  await mount(page, ui);
  await button(panel(page, '概览'), '恢复运行').click();
  await expect(page.getByRole('alert')).toContainText('恢复运行结果待确认');
  await expect(button(panel(page, '概览'), '恢复运行')).toHaveCount(0);
  await expect(button(page, '进入项目')).toBeDisabled();
  await tab(page, '备份与记录').click();
  const timeline = panel(page, '备份与记录').getByRole('region', { name: '恢复时间线' });
  await timeline.getByText('结果未知', { exact: true }).click();
  await expect(timeline.getByText('恢复操作已接受')).toBeVisible();
  await button(page, '刷新状态').click();
  await expect.poll(() => ui.count('GET', base)).toBe(1);
  expect(resumes).toBe(1);
  expect(mutationPaths(ui)).toEqual([]);
});

async function interceptUnconfirmedMutation(page, path, code) {
  const mutations = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/') && request.method() !== 'GET') mutations.push(`${request.method()} ${pathname}`);
  });
  await page.route(`**${path}`, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    // Keep the server snapshot unchanged, including on the hook's automatic list refresh.
    await route.fulfill({ status: 502, json: { code, error: 'Mutation outcome unconfirmed' } });
  });
  return mutations;
}

async function readAfter(page, path, action) {
  const pending = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === path);
  await action();
  const response = await pending;
  expect(response.ok()).toBe(true);
  return response.json();
}

test('project detail gates entry and Box actions after an unconfirmed release until refresh', async ({ page, ui }) => {
  const path = `${base}/sandbox/release`;
  const previousProject = structuredClone(ui.projects.get('paused'));
  ui.sessions.get('second-session').archivedAt = now;
  const mutations = await interceptUnconfirmedMutation(page, path, 'UNKNOWN_OUTCOME');
  await mount(page, ui);
  const enter = button(page, '进入项目');
  const overview = panel(page, '概览');
  const release = button(overview, '释放运行环境');
  const resume = button(overview, '恢复运行');
  await expect(enter).toBeEnabled();
  await expect(resume).toBeEnabled();

  const projects = await readAfter(page, '/api/projects', () => confirm(page, release, '保留项目、会话和挂载盘'));
  expect(projects.find(project => project.id === 'paused')).toEqual(previousProject);
  await expect(page.getByRole('alert')).toHaveText('释放运行环境结果待确认，请刷新项目状态。');
  await expect(enter).toBeDisabled();
  await expect(release).toBeDisabled();
  await expect(resume).toBeDisabled();
  await tab(page, '会话').click();
  const sessions = panel(page, '会话');
  const activeSession = button(sessions, '旧会话');
  await expect(activeSession).toBeDisabled();
  await expect(button(sessions, '同项目的另一个会话')).toBeEnabled();
  expect(mutations).toEqual([`POST ${path}`]);
  expect(ui.count('GET', base)).toBe(0);

  expect(await readAfter(page, base, () => button(page, '刷新状态').click())).toEqual(previousProject);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(enter).toBeEnabled();
  await expect(activeSession).toBeEnabled();
  await tab(page, '概览').click();
  await expect(release).toBeEnabled();
  await expect(resume).toBeEnabled();
  expect(ui.count('GET', base)).toBe(1);
  expect(mutations).toEqual([`POST ${path}`]);
});

test('project detail gates backup and archive after an unconfirmed backup until refresh', async ({ page, ui }) => {
  const path = `${base}/backup`;
  const project = ui.projects.get('paused');
  project.latestBackup = backup;
  project.sandboxBackup = { id: 'previous-backup', sandboxId: project.sandbox.id, status: 'succeeded', phase: '完成', updatedAt: now };
  const previousProject = structuredClone(project);
  const mutations = await interceptUnconfirmedMutation(page, path, 'TRANSPORT');
  await mount(page, ui);
  const lifecycle = page.getByRole('region', { name: '项目操作' });
  const records = panel(page, '备份与记录');
  const backupAction = button(records, '磁盘备份');
  const archive = button(lifecycle, '手动归档');
  const archiveExisting = button(lifecycle, '使用已有备份归档');
  await expect(archive).toBeEnabled();
  await expect(archiveExisting).toBeEnabled();
  await tab(page, '备份与记录').click();

  const projects = await readAfter(page, '/api/projects', () => backupAction.click());
  expect(projects.find(project => project.id === 'paused')).toEqual(previousProject);
  await expect(page.getByRole('alert')).toHaveText('磁盘备份结果待确认，请刷新项目状态。');
  await expect(backupAction).toBeDisabled();
  await expect(button(page, '进入项目')).toBeEnabled();
  await tab(page, '会话').click();
  await expect(button(panel(page, '会话'), '旧会话')).toBeEnabled();
  await tab(page, '概览').click();
  await expect(archive).toBeDisabled();
  await expect(archiveExisting).toHaveCount(0);
  await expect(button(panel(page, '概览'), '恢复运行')).toBeEnabled();
  await expect(button(panel(page, '概览'), '释放运行环境')).toBeEnabled();
  await tab(page, '备份与记录').click();
  expect(mutations).toEqual([`POST ${path}`]);
  expect(ui.count('GET', base)).toBe(0);

  expect(await readAfter(page, base, () => button(page, '刷新状态').click())).toEqual(previousProject);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(backupAction).toBeEnabled();
  await tab(page, '概览').click();
  await expect(archive).toBeEnabled();
  await expect(archiveExisting).toBeEnabled();
  expect(ui.count('GET', base)).toBe(1);
  expect(mutations).toEqual([`POST ${path}`]);
});

test('project detail completed project deletion stays in its own confirmed danger area', async ({ page, ui }) => {
  ui.addCompletedProject('paused');
  await mount(page, ui);
  await expect(button(panel(page, '概览'), '恢复使用中')).toBeEnabled();
  await expect(button(panel(page, '概览'), '恢复运行')).toHaveCount(0);
  await tab(page, '配置').click();
  const configuration = panel(page, '配置');
  await expect(configuration.getByRole('combobox', { name: '项目 Agent' })).toHaveCount(0);
  const danger = configuration.getByRole('region', { name: '危险操作' });
  await confirm(page, button(danger, '删除项目'), '删除不会使用旧备份兜底', false);
  expect(mutationPaths(ui)).toEqual([]);
  await confirm(page, button(danger, '删除项目'), '删除不会使用旧备份兜底');
  await expect(page.getByRole('tablist')).toHaveCount(0);
  expect(mutationPaths(ui)).toEqual([base]);
});

test('project detail archives from an existing backup and keeps cleanup separate from restore', async ({ page, ui }) => {
  const project = ui.projects.get('paused');
  Object.assign(project, { latestBackup: backup, imageSelection });
  await mount(page, ui);
  await tab(page, '配置').click();
  await button(panel(page, '配置'), '工具权限').click();
  const grants = page.getByRole('dialog', { name: /工具权限/ });
  await expect(grants.getByRole('radio', { name: /默认角色/ })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(grants).toHaveCount(0);

  await tab(page, '概览').click();
  const lifecycle = page.getByRole('region', { name: '项目操作' });
  const records = panel(page, '备份与记录');
  await expect(button(lifecycle, '手动归档')).toBeEnabled();
  await confirm(page, button(lifecycle, '手动归档'), '当前不支持跳过 Checkpoint', false);
  const archiveRequest = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === `${base}/archive`);
  await confirm(page, button(lifecycle, '使用已有备份归档'), '该时间之后未备份的数据不会保存');
  expect((await archiveRequest).postDataJSON()).toEqual({ useExistingBackup: true });
  await expect(button(lifecycle, '手动归档')).toHaveCount(0);
  await expect(button(lifecycle, '恢复项目')).toBeEnabled();
  await tab(page, '配置').click();
  await expect(button(panel(page, '配置'), '恢复项目')).toHaveCount(0);
  await expect(button(panel(page, '配置'), '新建 Sandbox')).toHaveCount(0);

  project.archiveCleanupSourceId = 'old-box';
  project.sandboxOperation.cleanupError = '环境仍待清理';
  await button(page, '刷新状态').click();
  await tab(page, '备份与记录').click();
  await expect(button(records, '磁盘备份')).toHaveCount(0);
  await expect(records.getByText(/环境仍待清理/)).toBeVisible();
  await tab(page, '概览').click();
  await expect(button(lifecycle, '恢复项目')).toHaveCount(0);
  const cleanupRequest = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === `${base}/archive`);
  await confirm(page, button(lifecycle, '重试清理'), '不会重新备份磁盘');
  expect((await cleanupRequest).postDataJSON()).toEqual({});
  await expect(button(lifecycle, '重试清理')).toHaveCount(0);
  expect(mutationPaths(ui)).toEqual([`${base}/archive`, `${base}/archive`]);
});


test('project detail keeps Harness upgrade, Checkpoint and disk backup separate', async ({ page, ui }) => {
  ui.projects.get('paused').sandbox.status = 'ready';
  await mount(page, ui);
  const overview = panel(page, '概览');
  await button(overview, '升级 Harness').click();
  await expect.poll(() => ui.count('POST', `${base}/sandbox/refresh-runtime`)).toBe(1);
  await button(overview, 'Checkpoint · 暂停').click();
  await expect.poll(() => ui.count('POST', `${base}/sandbox/checkpoint`)).toBe(1);
  await ui.checkpoint('paused', false);
  await expect(button(overview, '恢复运行')).toBeEnabled();
  await expect(button(overview, '升级 Harness')).toHaveCount(0);
  await tab(page, '备份与记录').click();
  await button(panel(page, '备份与记录'), '磁盘备份').click();
  await expect.poll(() => ui.count('POST', `${base}/backup`)).toBe(1);
  expect(mutationPaths(ui)).toEqual([`${base}/sandbox/refresh-runtime`, `${base}/sandbox/checkpoint`, `${base}/backup`]);
});

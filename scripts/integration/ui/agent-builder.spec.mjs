import { test, expect } from './fixture.mjs';

test('Agent builder edits steps, saves a draft and displays build failure logs', async ({ page, ui }) => {
  const drafts = [];
  const builds = [];
  const requestIds = [];
  await page.route('**/api/agent-builder/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/options')) return route.fulfill({ json: { configured: true, bases: [{ name: 'base', digest: 'a'.repeat(64) }], models: { codex: ['test-model'], 'claude-code': ['test-claude'] }, marketplaces: ['team'] } });
    if (path.endsWith('/drafts') && request.method() === 'GET') return route.fulfill({ json: drafts });
    if (path.endsWith('/drafts') && request.method() === 'POST') {
      const draft = { ...request.postDataJSON(), id: 'draft-1', version: 'v1' };
      drafts.push(draft);
      return route.fulfill({ json: draft });
    }
    if (path.endsWith('/drafts/draft-1/builds') && request.method() === 'GET') return route.fulfill({ json: builds });
    if (path.endsWith('/drafts/draft-1/builds') && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual({ expectedVersion: 'v1' });
      requestIds.push(request.headers()['idempotency-key']);
      if (requestIds.length === 1) return route.fulfill({ status: 503, json: { error: 'request outcome unavailable' } });
      const build = { id: 'build-1', draftId: 'draft-1', status: 'running', logs: ['isolated build started'], createdAt: '2026-01-01T00:00:00Z' };
      builds.push(build);
      return route.fulfill({ json: build });
    }
    if (path.endsWith('/builds/build-1')) return route.fulfill({ json: { ...builds[0], status: 'failed', logs: ['isolated build started', 'verification failed'], error: 'verification failed' } });
    return route.fulfill({ status: 404, json: { error: 'unexpected route' } });
  });
  await page.route('**/__agent-builder-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>' }));
  await page.goto('/__agent-builder-test');
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountAgentBuilder } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountAgentBuilder(document.getElementById('root'));
  });
  await page.getByLabel('Agent 名称').fill('Build agent');
  await page.getByLabel('Codex', { exact: true }).check();
  await page.getByRole('button', { name: '添加 Plugin' }).click();
  await expect(page.getByRole('button', { name: '保存草稿' })).toBeDisabled();
  await page.getByLabel('来源').fill('tool@team');
  await expect(page.getByText('Plugin 需要启用 Claude Code。')).toBeVisible();
  await expect(page.getByRole('button', { name: '构建并验证' })).toBeDisabled();
  await page.getByLabel('Claude Code', { exact: true }).check();
  await page.getByRole('button', { name: '添加 指令' }).click();
  await page.getByLabel('来源').last().fill('AGENTS.md');
  await page.getByLabel('AGENTS.md', { exact: true }).fill('# Instructions');
  await page.getByText('Agentfile 高级编辑').click();
  await expect(page.getByRole('textbox', { name: 'Agentfile', exact: true })).toHaveValue('FROM base\nRUN claude plugin install tool@team\nCOPY AGENTS.md AGENTS.md\n');
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存。')).toBeVisible();
  expect(drafts[0].files['AGENTS.md']).toBe('# Instructions');
  await page.getByRole('button', { name: '构建并验证' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'request outcome unavailable' })).toBeVisible();
  await page.getByRole('button', { name: '构建并验证' }).click();
  expect(requestIds[0]).toEqual(requestIds[1]);
  await expect(page.getByLabel('构建日志')).toContainText('verification failed');
  await expect(page.getByText('失败', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '构建并验证' }).click();
  expect(requestIds[2]).not.toEqual(requestIds[1]);
});

test('drafts can be saved without a worker and options can be refreshed', async ({ page, ui }) => {
  let configured = false;
  let saved;
  await page.route('**/api/agent-builder/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/options')) return route.fulfill({ json: { configured, bases: configured ? [{ name: 'base', digest: 'a'.repeat(64) }] : [], models: { codex: ['test-model'] }, marketplaces: [] } });
    if (path.endsWith('/drafts') && request.method() === 'GET') return route.fulfill({ json: [] });
    if (path.endsWith('/drafts') && request.method() === 'POST') {
      saved = { ...request.postDataJSON(), id: 'draft-1', version: 'v1' };
      return route.fulfill({ json: saved });
    }
    if (path.endsWith('/drafts/draft-1/builds')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: 'unexpected route' } });
  });
  await page.route('**/__agent-builder-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>' }));
  await page.goto('/__agent-builder-test');
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountAgentBuilder } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountAgentBuilder(document.getElementById('root'));
  });
  await expect(page.getByText('构建服务尚未配置。可以先保存草稿。')).toBeVisible();
  await page.getByLabel('Agent 名称').fill('Offline draft');
  await expect(page.getByRole('button', { name: '构建并验证' })).toBeDisabled();
  await page.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.getByText('草稿已保存。')).toBeVisible();
  expect(saved.name).toBe('Offline draft');
  configured = true;
  await page.getByRole('button', { name: '刷新构建服务状态' }).click();
  await expect(page.getByLabel('基础 Harness')).toHaveValue('base');
  await page.getByLabel('Codex', { exact: true }).check();
  await expect(page.getByRole('button', { name: '构建并验证' })).toBeEnabled();
});

test('published releases are read-only in Agent management', async ({ page, ui }) => {
  await page.route('**/api/agents', route => route.fulfill({ json: [{ id: 'default', name: 'Published', description: 'Release', revision: 'a'.repeat(64), remoteSkills: [], skills: [], coCellSkillEnabled: true, release: { digest: 'sha256:' + 'b'.repeat(64), harnessRevision: 'c'.repeat(64) } }] }));
  await page.route('**/__agent-builder-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>' }));
  await page.goto('/__agent-builder-test');
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountAgentManagement } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountAgentManagement(document.getElementById('root'));
  });
  const release = page.getByRole('region', { name: 'Agent Release' });
  await expect(release.getByText('Published')).toBeVisible();
  await expect(release.getByText('sha256:' + 'b'.repeat(64))).toBeVisible();
  await expect(release.getByRole('button')).toHaveCount(0);
});

test('delayed builder options preserve early edits and initialize selected engine models', async ({ page, ui }) => {
  let respondOptions;
  const optionsRequested = new Promise(resolve => { respondOptions = resolve; });
  let releaseOptions;
  const optionsGate = new Promise(resolve => { releaseOptions = resolve; });
  await page.route('**/api/agent-builder/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/options')) {
      respondOptions();
      await optionsGate;
      return route.fulfill({ json: { configured: true, bases: [{ name: 'base', digest: 'a'.repeat(64) }], models: { codex: ['test-model'], 'claude-code': ['test-claude'] }, marketplaces: ['team'] } });
    }
    if (path.endsWith('/drafts')) return route.fulfill({ json: [] });
    return route.fulfill({ status: 404, json: { error: 'unexpected route' } });
  });
  await page.route('**/__agent-builder-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>' }));
  await page.goto('/__agent-builder-test');
  await page.evaluate(async () => {
    const refresh = (await import('/@react-refresh')).default;
    refresh.injectIntoGlobalHook(window);
    window.$RefreshReg$ = () => {};
    window.$RefreshSig$ = () => type => type;
    window.__vite_plugin_react_preamble_installed__ = true;
    const { mountAgentBuilder } = await import('/fe/features/shared-files/AgentBuilder.test-fixture.tsx');
    mountAgentBuilder(document.getElementById('root'));
  });
  await optionsRequested;
  await page.getByLabel('Agent 名称').fill('Early name');
  await page.getByLabel('Codex', { exact: true }).check();
  await page.getByLabel('Claude Code', { exact: true }).check();
  await page.getByLabel('描述').fill('Early description');
  releaseOptions();
  await expect(page.getByLabel('基础 Harness')).toHaveValue('base');
  await expect(page.getByLabel('模型').nth(0)).toHaveValue('test-model');
  await expect(page.getByLabel('模型').nth(1)).toHaveValue('test-claude');
  await expect(page.getByLabel('Agent 名称')).toHaveValue('Early name');
  await expect(page.getByLabel('描述')).toHaveValue('Early description');
  await expect(page.getByRole('button', { name: '添加 Plugin' })).toBeEnabled();
});

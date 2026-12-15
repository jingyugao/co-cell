import { test, expect } from './fixture.mjs';

const options = { configured: true, fileDrafts: true, draftStorageConfigured: true,
  bases: [{ name: 'base', digest: 'a'.repeat(64) }],
  models: { codex: ['test-model'], 'claude-code': ['test-claude'] }, marketplaces: ['team'] };
const draftId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const buildId = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

test('a dual-engine file draft can be saved offline and built with retry-safe submission', async ({ page, ui }) => {
  let configured = false;
  let draft;
  const requestIds = [];
  let build;
  await page.route('**/api/agent-builder/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/options')) return route.fulfill({ json: { ...options, configured } });
    if (path.endsWith('/builtin')) return route.fulfill({ json: { paths: [] } });
    if (path.endsWith('/drafts') && request.method() === 'GET') return route.fulfill({ json: [] });
    if (path.endsWith('/drafts') && request.method() === 'POST') {
      draft = { ...request.postDataJSON(), name: 'Build agent', id: draftId, version: 'v1' };
      return route.fulfill({ json: draft });
    }
    if (path.endsWith(`/drafts/${draftId}/builds`) && request.method() === 'GET') return route.fulfill({ json: build ? [build] : [] });
    if (path.endsWith(`/drafts/${draftId}/builds`) && request.method() === 'POST') {
      expect(request.postDataJSON()).toEqual({ expectedVersion: 'v1' });
      requestIds.push(request.headers()['idempotency-key']);
      if (requestIds.length === 1) return route.fulfill({ status: 503, json: { error: 'request outcome unavailable' } });
      build = { id: buildId, draftId, status: 'running', logs: ['isolated build started'], createdAt: '2026-01-01T00:00:00Z' };
      return route.fulfill({ json: build });
    }
    if (path.endsWith(`/builds/${buildId}`))
      return route.fulfill({ json: { ...build, status: 'failed', logs: ['verification failed'], error: 'verification failed' } });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/#files');
  await page.getByRole('button', { name: '新建草稿', exact: true }).click();
  const config = 'name: Build agent\nmodels:\n  codex: test-model\n  claude-code: test-claude\nmultiAgent: false\n';
  await page.getByRole('button', { name: 'agent.yaml', exact: true }).click();
  await page.getByLabel('文件内容').fill(config);
  await page.getByRole('button', { name: '保存文件', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '草稿已保存' })).toBeVisible();
  expect(draft.files['agent.yaml']).toBe(config);
  expect(draft.files.Agentfile).toBe('FROM base\n');
  const submit = page.getByRole('button', { name: '构建并验证' });
  await expect(submit).toBeDisabled();

  configured = true;
  await page.getByRole('button', { name: '刷新构建服务状态' }).click();
  await submit.click();
  await expect(page.getByRole('alert').filter({ hasText: 'request outcome unavailable' })).toBeVisible();
  await submit.click();
  expect(requestIds[0]).toBe(requestIds[1]);
  await expect(page.getByLabel('构建日志')).toContainText('verification failed');
  await submit.click();
  expect(requestIds[2]).not.toBe(requestIds[1]);
});

test('published releases remain available to projects without file mutation actions', async ({ page, ui }) => {
  const release = { id: draftId, name: 'Published', release: { digest: 'sha256:' + 'a'.repeat(64), harnessRevision: 'b'.repeat(64) } };
  await page.route('**/api/agents', route => route.fulfill({ json: [release] }));
  await page.route('**/api/agent-builder/**', route => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({ json: path.endsWith('/options') ? options : path.endsWith('/builtin') ? { paths: [] } : [] });
  });
  await page.goto('/#files');
  const list = page.getByRole('region', { name: '可用 Agent', exact: true });
  await expect(list.getByText('Published')).toBeVisible();
  await expect(page.getByRole('link', { name: '查看 Release 清单' })).toHaveAttribute('href', `/api/agents/${draftId}/release`);
  await expect(page.getByRole('button', { name: /管理.*模型|复制到草稿|保存文件/ })).toHaveCount(0);
});

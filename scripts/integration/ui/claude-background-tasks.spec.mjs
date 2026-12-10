import { test, expect } from './fixture.mjs';

test('Claude background tasks show live state and request logs only while expanded', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  const task = { id: 'task-1', name: '编译工作区', status: 'running', action: '正在构建', startedAt: session.createdAt, lastActivityAt: session.createdAt };
  const api = `**/api/sessions/${session.id}/background-tasks`;
  let listReads = 0;
  const cursors = [];
  await page.route(api, route => {
    listReads++;
    return route.fulfill({ json: { status: 'available', tasks: [task] } });
  });
  await page.route(`${api}/${task.id}/logs*`, route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    return route.fulfill({ json: cursor === null ? { status: 'available', text: '第一行\n', cursor: 'a', reset: true }
      : cursor === 'a' ? { status: 'available', text: '第二行\n', cursor: 'b', reset: false }
      : { status: 'missing' } });
  });
  await page.clock.install();
  await page.goto(`/sessions/${session.id}`, { waitUntil: 'domcontentloaded' });
  const button = page.getByRole('button', { name: '后台任务', exact: true });
  await expect(button).toBeVisible();
  expect(listReads).toBe(0);
  await button.click();
  const panel = page.getByRole('region', { name: '后台任务', exact: true });
  await expect(panel.getByText('运行中', { exact: true })).toBeVisible();
  await expect(panel.getByText(task.name, { exact: true })).toBeVisible();
  await expect(panel.getByText(task.action, { exact: true })).toBeVisible();
  expect(cursors).toEqual([]);
  await panel.getByRole('button', { name: '查看日志' }).click();
  await expect(panel.getByText('第一行')).toBeVisible();
  await page.clock.fastForward(2_500);
  await expect(panel.getByText('第二行')).toBeVisible();
  expect(cursors.slice(0, 2)).toEqual([null, 'a']);
  task.status = 'completed';
  task.summary = '构建完成';
  await page.clock.fastForward(6_000);
  await expect(panel.getByText('已完成', { exact: true })).toBeVisible();
  await expect(panel.getByText(task.summary, { exact: true })).toBeVisible();
  await expect(panel.getByText(/日志暂不可用/)).toBeVisible();

  await button.click();
  await expect(panel).toBeHidden();
  const before = [listReads, cursors.length];
  await page.clock.fastForward(12_000);
  expect([listReads, cursors.length]).toEqual(before);
});

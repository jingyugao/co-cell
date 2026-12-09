import { test, expect } from './fixture.mjs';

test('an idle Claude session shows external Codex history and polls until the child finishes', async ({ page, ui }) => {
  await ui.complete('paused');
  const session = ui.sessions.get('old-session');
  session.agentKind = 'claude-code';
  const prompt = '检查工作目录';
  const turn = {
    id: 'codex-turn', prompt, images: [], status: 'running', startedAt: session.createdAt,
    items: [
      { id: 'user', type: 'agent_message', text: `用户：\n\n${prompt}` },
      { id: 'tool', type: 'command_execution', status: 'completed', command: 'pwd',
        exit_code: 0, aggregated_output: session.settings.workingDirectory },
    ],
  };
  const threadId = 'external-codex';
  const child = {
    threadId, parentThreadId: session.threadId, path: threadId,
    nickname: 'Codex exec', depth: 1, startedAt: session.createdAt, turns: [turn],
  };
  let reads = 0;
  await page.route(`**/api/sessions/${session.id}/subagents`, async route => {
    reads++;
    await route.fulfill({ json: [child] });
  });
  await page.clock.install();
  await page.goto(`/sessions/${session.id}`, { waitUntil: 'domcontentloaded' });
  await expect(ui.send).toBeVisible();
  const button = page.getByRole('button', { name: /^子代理\s*1$/ });
  await expect(button).toBeVisible();
  await button.click();
  const dialog = page.getByRole('dialog', { name: '子代理', exact: true });
  await dialog.getByText(child.nickname, { exact: true }).click();
  await expect(dialog.getByText('执行中', { exact: true })).toBeVisible();
  await expect(dialog.getByText('用户：', { exact: true })).toBeVisible();
  await expect(dialog.getByText(prompt, { exact: true })).toBeVisible();
  await dialog.getByText('pwd', { exact: true }).click();
  await expect(dialog.locator('.terminal-output')).toHaveText(`$ pwd\n\n${session.settings.workingDirectory}`);
  await expect(dialog.locator('.terminal-output')).toBeVisible();

  turn.items.push({ id: 'progress', type: 'agent_message', text: '已读取路径，正在核对。' });
  await page.clock.fastForward(5_000);
  await expect(dialog.getByText('已读取路径，正在核对。', { exact: true })).toBeVisible();

  turn.status = 'completed';
  turn.items.push({ id: 'answer', type: 'agent_message', text: '工作目录已确认。' });
  await page.clock.fastForward(5_000);
  await expect(dialog.getByText('工作目录已确认。', { exact: true })).toBeVisible();
  await expect(dialog.getByText('已完成', { exact: true })).toBeVisible();
  const completedReads = reads;
  await page.clock.fastForward(10_000);
  expect(reads).toBe(completedReads);
});

test('a running Codex session discovers native subagents after an empty history', async ({ page, ui }) => {
  await ui.complete('paused');
  ui.setRunning();
  const session = ui.sessions.get('old-session');
  const children = [];
  await page.route(`**/api/sessions/${session.id}/subagents`, route => route.fulfill({ json: children }));
  await page.clock.install();
  await page.goto(`/sessions/${session.id}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^子代理\s*0$/ }).click();
  const dialog = page.getByRole('dialog', { name: '子代理', exact: true });
  await expect(dialog.getByText('此对话还没有子代理。', { exact: true })).toBeVisible();

  children.push({
    threadId: 'native-child', parentThreadId: session.threadId, path: '/root/reviewer', depth: 1,
    startedAt: session.createdAt, turns: [{
      id: 'review', prompt: '', images: [], status: 'completed', startedAt: session.createdAt,
      items: [{ id: 'reply', type: 'agent_message', text: '原生子代理已完成审查。' }],
    }],
  });
  await page.clock.fastForward(5_000);
  await dialog.getByText('reviewer', { exact: true }).click();
  await expect(dialog.getByText('原生子代理已完成审查。', { exact: true })).toBeVisible();
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures.mjs';
import { fileURL, finish, waitFor } from '../support/agent.mjs';
import { createThroughUI } from '../ui/fixture.mjs';

test.use({ screenshot: 'off' });

test('core: Codex and Claude Code share a browser project but keep independent histories', async ({ livePage: page, environment: env }) => {
  const filename = `handoff-${randomUUID()}.txt`;
  const value = randomUUID();
  const receipt = `written-${randomUUID()}`;
  const submissions = [];
  page.on('websocket', socket => {
    const id = /^\/api\/sessions\/([^/]+)\/app-server$/.exec(new URL(socket.url()).pathname)?.[1];
    if (id) socket.on('framesent', frame => {
      if (JSON.parse(String(frame.payload)).method === 'turn/start') submissions.push({ id, transport: 'WebSocket' });
    });
  });
  page.on('request', request => {
    const id = /^\/api\/sessions\/([^/]+)\/turns$/.exec(new URL(request.url()).pathname)?.[1];
    if (id && request.method() === 'POST') submissions.push({ id, transport: 'HTTP' });
  });

  async function createdBy(path, submit) {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === path, { timeout: env.config.operationTimeout }),
      submit(),
    ]);
    assert.equal(response.status(), 201, `POST ${path} returned HTTP ${response.status()}`);
    return response.json();
  }

  await page.goto('/#projects');
  const name = env.name('browser-handoff');
  env.singleProjectName = name;
  await env.persist();
  const { id: projectId } = await createdBy('/api/projects', () => createThroughUI(page, name));
  assert.equal(env.projects.get(projectId), name);
  await expect(page).toHaveURL(url => url.pathname === `/projects/${projectId}` && !url.hash);
  const project = await env.waitProject(projectId, { kind: 'create', status: 'ready' });
  const { capabilities } = await env.json(`/api/config?projectId=${encodeURIComponent(projectId)}`);
  const engine = page.getByRole('combobox', { name: '执行引擎', exact: true });
  await expect(engine.locator('option')).toContainText(['Codex', 'Claude Code']);

  async function checkHistory({ id, prompt, reply }) {
    await expect(page).toHaveURL(url => url.pathname === `/sessions/${id}`);
    await expect(page.locator('.user-message p')).toHaveText([prompt]);
    const answer = page.locator('.agent-message').last();
    await expect(answer).toContainText(reply);
    await expect(answer).toBeVisible();
  }

  async function send(agentKind, prompt, reply) {
    if (agentKind === 'claude-code') assert(!prompt.includes(value));
    await engine.selectOption(agentKind);
    await expect(engine).toHaveValue(agentKind);
    await page.getByRole('textbox', { name: '任务描述', exact: true }).fill(prompt);
    const sendButton = page.getByRole('button', { name: '发送任务', exact: true });
    await expect(sendButton).toBeEnabled({ timeout: env.config.operationTimeout });
    const session = await createdBy('/api/sessions', () => sendButton.click());
    assert(env.sessions.has(session.id));
    assert.equal(session.projectId, projectId);
    assert.equal(session.agentKind, agentKind);
    const started = await waitFor(env, `${agentKind} first turn`, () => env.json(`/api/sessions/${session.id}`),
      current => current.turns.length > 0, env.config.operationTimeout);
    const result = await finish(env, session, started.turns[0].id);
    const history = { id: session.id, threadId: result.session.threadId, agentKind, prompt, reply };
    await checkHistory(history);
    return history;
  }

  const codex = await env.step('Write the random value with Codex', async () => {
    const history = await send('codex',
      `Create only ./${filename} in the current directory containing exactly ${value}. Do not use subagents, credentials or network. Reply only ${receipt}`, receipt);
    assert.equal((await env.json(fileURL(project, filename))).trim(), value);
    return history;
  });

  await page.getByRole('button', { name: /^新建会话/ }).click();
  await expect(page).toHaveURL(url => url.pathname === `/projects/${projectId}` && !url.hash);
  const claude = await env.step('Read the file from a fresh Claude Code session without providing its value', () =>
    send('claude-code', `Use Read to read only ./${filename} in the current directory. Do not modify files or use subagents, credentials or network. Reply only with the file contents.`, value));
  assert.notEqual(codex.id, claude.id);
  assert.notEqual(codex.threadId, claude.threadId);

  await env.step('Verify both histories after reload and session switching', async () => {
    await page.reload();
    await checkHistory(claude);
    await page.getByRole('tab', { name: '项目会话' }).click();
    for (const history of [codex, claude]) {
      await page.locator(`button[data-session-id="${history.id}"]`).click();
      await checkHistory(history);
      if (history === claude) await expect(page.locator('.agent-message').filter({ hasText: receipt })).toHaveCount(0);
      const session = await env.json(`/api/sessions/${history.id}`);
      assert.equal(session.projectId, projectId);
      assert.equal(session.agentKind, history.agentKind);
      assert.equal(session.threadId, history.threadId);
      assert.deepEqual(session.turns.map(turn => turn.prompt), [history.prompt]);
      const [turn] = session.turns;
      assert.equal(turn.status, 'completed');
      const answer = turn.items.findLast(item => item.type === 'agent_message');
      assert(answer?.text.includes(history.reply), 'Persisted answer differs from the visible result');
      if (history === claude) {
        // ACP retains the tool input and output for both Read and shell commands.
        assert(turn.items.some(item => item.status === 'completed' && (
          item.type === 'mcp_tool_call' && JSON.stringify(item.arguments)?.includes(filename)
            && JSON.stringify(item.result)?.includes(value)
          || item.type === 'command_execution' && item.command.includes(filename) && item.aggregated_output.includes(value)
        )), 'Missing completed file read with the expected content');
      }
    }
    assert.equal(env.sessions.size, 2);
    assert.deepEqual(submissions, [
      { id: codex.id, transport: capabilities.nativeWebSocket ? 'WebSocket' : 'HTTP' },
      { id: claude.id, transport: 'HTTP' },
    ]);
    return { projectId, submissions };
  });
});

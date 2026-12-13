import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, copyFile, mkdtemp, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { startClaudeAcpHost } from './server.mjs';
import { createClaudeHistoryReader, createClaudeNotificationReader, createClaudeTaskHistoryReader, mergeClaudeHistory, readClaudeNativeHistory, unmappedClaudeNotifications } from './native-history.mjs';

test('multi-cwd notifications and unfinished reports retain their native branches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-notice-fixture-'));
  const cwd = '/home/agent/workspace', sessionId = '10000000-0000-4000-8000-000000000002';
  const project = join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    await mkdir(project, { recursive: true });
    const output = join(root, 'task-3.output');
    const fixture = (await readFile(new URL('./fixtures/task-notifications-multi-cwd.jsonl', import.meta.url), 'utf8'))
      .replace('<status>cancelled</status>', `<output-file>${output}</output-file><status>cancelled</status>`);
    await writeFile(join(project, sessionId + '.jsonl'), fixture);
    const read = createClaudeHistoryReader(root);
    const history = await read(cwd, sessionId);
    assert.deepEqual(history.turns.map(turn => [turn.prompt, turn.items.map(item => item.text)]),
      [['Question', ['Ordinary answer']], ['Next question', ['Next answer']]]);
    assert.deepEqual(history.notifications.map(turn => [turn.prompt, turn.taskNotification.reporting, turn.taskNotification.summary, turn.taskNotification.result, turn.taskNotification.report, turn.items.map(item => item.text)]), [
      ['后台任务通知 · task-1 · 已完成', 'incomplete', 'Job finished', 'Result inline', 'Detailed report', ['Checking the report', 'More progress']],
      ['后台任务通知 · task-2 · 失败', 'incomplete', 'Job failed', undefined, undefined, []],
      ['后台任务通知 · task-3 · 已取消', 'incomplete', undefined, undefined, undefined, []],
    ]);
    const visible = unmappedClaudeNotifications([{ id: 'web', items: [{ id: 'agent_message_chunk:msg_check', type: 'agent_message' }] }], history.notifications);
    assert.equal(visible.length, 3);
    assert.deepEqual(visible[0].items.map(item => item.text), ['More progress']);
    await writeFile(output, 'Report without a Claude reply');
    const refreshed = await read(cwd, sessionId);
    assert.equal(refreshed.notifications[2].taskNotification.report, 'Report without a Claude reply');
    assert.equal(refreshed.notifications[2].taskNotification.reporting, 'incomplete');
    await writeFile(join(project, sessionId + '.jsonl'), fixture.replace(sessionId, '10000000-0000-4000-8000-000000000099'));
    await assert.rejects(readClaudeNativeHistory(root, cwd, sessionId), /ID 不匹配/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const [phase, outcome, label] of [
  ['running', 'failed', '失败'], ['running', 'completed', '已完成'],
  ['ended', 'failed', '失败'], ['ended', 'completed', '已完成'], ['ended', 'cancelled', '已取消'],
]) {
  test(`native ${outcome} notification with the foreground Turn ${phase}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocell-queued-notice-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cwd = '/home/agent/workspace', sessionId = randomUUID();
    const directory = join(root, 'projects', '-home-agent-workspace');
    await mkdir(directory, { recursive: true });
    const transcript = join(directory, sessionId + '.jsonl'), output = join(root, 'task.output');
    const row = (second, fields) => ({ uuid: randomUUID(), sessionId, cwd, timestamp: `2026-01-01T00:00:${second}Z`, ...fields });
    const append = (...rows) => appendFile(transcript, rows.map(value => JSON.stringify(value) + '\n').join(''));
    const input = row('01', { type: 'user', message: { content: 'Run a background command' } });
    const launch = row('02', { type: 'assistant', parentUuid: input.uuid,
      message: { content: [{ type: 'tool_use', name: 'Bash', id: 'launch-tool', input: { run_in_background: true } }] } });
    const launched = row('03', { type: 'user', parentUuid: launch.uuid, toolUseResult: { backgroundTaskId: 'task-one' },
      message: { content: [{ type: 'tool_result', tool_use_id: 'launch-tool',
        content: `Command running in background with ID: task-one. Output is being written to: ${output}. You will be notified when it completes.` }] } });
    const foreground = row('04', { type: 'assistant', parentUuid: launched.uuid,
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Foreground answer' }] } });
    const summary = outcome === 'failed' ? 'Command failed with exit code 7' : `Command ${outcome}`;
    const header = `<task-notification><task-id>task-one</task-id><tool-use-id>launch-tool</tool-use-id><output-file>${output}</output-file><status>${outcome}</status><summary>${summary}</summary><result>Native result</result></task-notification>`;
    const queue = row('05', { uuid: undefined, type: 'queue-operation', operation: 'enqueue', content: header });
    const forged = row('05', { ...queue, content: header.replace('task-one', 'unbound') });
    await append(input, launch, launched, ...(phase === 'ended' ? [foreground] : []), queue, forged);
    await writeFile(output, 'Native report\n');
    const read = createClaudeNotificationReader(root);
    const readTasks = createClaudeTaskHistoryReader(root);
    const before = await read(cwd, sessionId);
    assert.deepEqual(before.map(notice => [notice.prompt, notice.taskNotification.summary, notice.taskNotification.reporting, notice.taskNotification.report]),
      [[`后台任务通知 · task-one · ${label}`, summary, 'incomplete', 'Native report\n']]);
    assert.deepEqual((await readTasks(cwd, sessionId)).map(task => [task.id, task.status]), [['task-one', outcome]]);
    const notice = phase === 'running'
      ? row('05', { type: 'attachment', parentUuid: launched.uuid, attachment: {
        type: 'queued_command', commandMode: 'task-notification', origin: { kind: 'task-notification', producer: 'session-task' }, prompt: header,
      } })
      : row('06', { type: 'user', turnOrigin: 'task_notification', parentUuid: foreground.uuid, message: { content: header } });
    const reply = row('07', { type: 'assistant', parentUuid: notice.uuid,
      message: { id: 'progress', stop_reason: null, content: [{ type: 'text', text: 'Partial progress' }] } });
    await append(notice, reply, row('08', { type: 'system', subtype: 'task_progress', task_id: 'task-one', status: 'running' }));
    assert.deepEqual((await readTasks(cwd, sessionId)).map(task => [task.id, task.status]), [['task-one', outcome]]);
    const after = await createClaudeHistoryReader(root)(cwd, sessionId);
    assert.deepEqual(after.notifications.map(n => [n.id, n.taskNotification.result, n.taskNotification.report, n.taskNotification.reporting, n.items.map(i => i.text)]),
      [[before[0].id, 'Native result', 'Native report\n', 'incomplete', ['Partial progress']]]);
    assert.equal(after.turns.length, 1);
    assert.equal(after.turns[0].turnOrigin, 'terminal');
    assert.equal(after.turns[0].completedAt, phase === 'running' ? undefined : foreground.timestamp);
    assert.equal(after.turns[0].items.some(item => item.id === 'native-history-incomplete'), false);
    if (phase === 'running') {
      await append({ ...foreground, timestamp: '2026-01-01T00:00:08Z', parentUuid: reply.uuid });
      const completed = await createClaudeHistoryReader(root)(cwd, sessionId);
      assert.equal(completed.turns[0].completedAt, '2026-01-01T00:00:08Z');
      assert.equal(completed.turns[0].items.some(item => item.id === 'native-history-incomplete'), false);
      const visible = unmappedClaudeNotifications(completed.turns, completed.notifications);
      assert.ok(completed.turns[0].items.some(item => item.text === 'Foreground answer'));
      assert.equal(visible[0].taskNotification.reporting, 'incomplete');
    }
  });
}

test('same content and time cannot prove web and terminal turns are identical', () => {
  const turn = (id, startedAt) => ({ id, startedAt, prompt: 'same question', items: [] });
  const native = [turn('cli', '2026-01-01T00:00:00Z'), turn('web-native', '2026-01-01T00:00:10Z')];
  const web = turn('web', '2026-01-01T00:00:09Z');
  assert.deepEqual(mergeClaudeHistory([web], native).map(t => t.id), ['cli', 'web', 'web-native']);
});

for (const scenario of ['late transcript', 'same text twice', 'fork', 'ambiguous identity', 'unaccounted user record', 'unknown same-text steer']) {
  test(`Host steer history preserves Turn ownership and item order with ${scenario}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'cocell-claude-steer-'));
    const workspace = join(root, 'workspace'), config = join(root, 'config'), directory = join(root, 'state');
    const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(directory);
    const nativeId = randomUUID(), session = randomUUID(), webId = randomUUID(), token = 'x'.repeat(40);
    const transcript = join(project, nativeId + '.jsonl'), stateFile = join(directory, session + '.json');
    const stamp = '2026-01-01T00:00:00.000Z', nextStamp = '2026-01-01T00:01:00.000Z';
    const record = (type, content, parentUuid = null, id, timestamp = stamp) => ({ type, uuid: randomUUID(), parentUuid,
      cwd: workspace, sessionId: nativeId, timestamp, message: { role: type, id, content } });
    const initial = record('user', 'initial prompt');
    const tool = record('assistant', [{ type: 'tool_use', id: 'tool', name: 'Read', input: {} }], initial.uuid);
    const parent = record('user', [{ type: 'tool_result', tool_use_id: 'tool', content: 'read output' }], tool.uuid);
    const beforeSteer = record('assistant', [{ type: 'text', text: 'Native-only progress' }], parent.uuid, 'msg-progress');
    const steer = record('user', 'follow up', beforeSteer.uuid);
    const thought = record('assistant', [{ type: 'thinking', thinking: 'Continue' }], steer.uuid, 'msg-thought');
    const twice = scenario === 'same text twice';
    const second = record('user', steer.message.content, thought.uuid);
    const nativeOnly = record('assistant', [{ type: 'text', text: 'Native-only continuation' }], twice ? second.uuid : thought.uuid, 'msg-native');
    const answer = record('assistant', [{ type: 'text', text: 'Final' }], nativeOnly.uuid, 'msg-answer');
    const next = record('user', steer.message.content, answer.uuid, undefined, nextStamp);
    const nextAnswer = record('assistant', [{ type: 'text', text: 'Independent next answer' }], next.uuid, 'msg-next', nextStamp);
    const failedItem = { id: 'web-only', type: 'mcp_tool_call', server: 'claude', tool: 'Read', arguments: {}, status: 'failed' };
    const items = [{ id: 'tool', type: 'mcp_tool_call', server: 'claude', tool: 'Read', arguments: {}, status: 'completed' }, failedItem,
      { id: 'agent_thought_chunk:msg-thought', type: 'reasoning', text: 'Continue' },
      { id: 'agent_message_chunk:msg-answer', type: 'agent_message', text: 'Final' }];
    // Legacy accepted steering had text but no persisted position or native Turn link.
    const saved = { id: webId, prompt: initial.message.content, images: [], startedAt: stamp, status: 'completed', items,
      userInputRequests: [{ id: 'question', questions: [{ title: 'Continue?' }], status: 'answered',
        answer: 'Yes', createdAt: stamp, beforeItemIndex: 3 }],
      additionalUserInputs: Array(twice ? 2 : 1).fill(steer.message.content) };
    // The first submission may have been injected before losing its reply.
    // The only native user record could belong to either submission.
    const unknown = scenario === 'unknown same-text steer';
    const steers = unknown ? ['unknown', 'accepted'].map(status => ({
      id: randomUUID(), prompt: steer.message.content, turnId: webId, status,
    })) : undefined;
    await writeFile(stateFile, JSON.stringify({ id: session, cwd: workspace, threadId: nativeId, turns: [saved],
      steers, writer: { mode: 'terminal', headUuid: answer.uuid, headConfirmed: true } }));
    const encode = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
    await writeFile(transcript, encode([initial, tool, parent]));
    const oldConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    let host;
    t.after(async () => {
      await host?.close();
      if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfig;
      await rm(root, { recursive: true, force: true });
    });
    const start = () => startClaudeAcpHost({ directory, workspace, command: '/does-not-exist', port: 0, localToken: token });
    const read = async (query = '') => {
      const response = await fetch(`http://127.0.0.1:${host.port}/sessions/${session}${query}`, { headers: { authorization: 'Bearer ' + token } });
      assert.equal(response.status, 200);
      return response.json();
    };
    host = await start();
    assert.equal((await read()).turns.find(turn => turn.id === webId).additionalUserInputPositions, undefined);
    const branch = scenario === 'fork' ? [record('user', 'other branch', parent.uuid)] : [];
    const duplicate = scenario === 'ambiguous identity' ? [{ ...steer }] : [];
    const unmatched = scenario === 'unaccounted user record' ? [second] : [];
    if (unmatched.length) nativeOnly.parentUuid = second.uuid;
    await appendFile(transcript, encode([beforeSteer, steer, ...duplicate, thought, ...(twice ? [second] : unmatched), nativeOnly, answer, ...branch, next, nextAnswer]));
    const before = await readFile(transcript);
    const full = await read();
    const owner = full.turns.find(turn => turn.id === webId);
    if (branch.length || duplicate.length || unmatched.length || unknown) {
      assert.equal(owner.additionalUserInputPositions, undefined);
      assert.ok(full.turns.some(turn => turn.id === steer.uuid));
      return;
    }
    assert.deepEqual(full.turns.map(turn => turn.id), [webId, next.uuid]);
    assert.equal(owner.nativeTurnId, initial.uuid);
    assert.deepEqual(owner.additionalUserInputs, saved.additionalUserInputs);
    assert.deepEqual(owner.items.map(item => item.id), [items[0].id, failedItem.id, `${beforeSteer.uuid}-0`, items[2].id, `${nativeOnly.uuid}-0`, items[3].id]);
    assert.deepEqual(owner.items[1], failedItem);
    assert.equal(owner.userInputRequests[0].beforeItemIndex, 4);
    assert.deepEqual(owner.additionalUserInputPositions, [{ beforeItemIndex: 3, itemId: steer.uuid },
      ...(twice ? [{ beforeItemIndex: 4, itemId: second.uuid }] : [])]);
    const persisted = JSON.parse(await readFile(stateFile, 'utf8')).turns[0];
    assert.equal(persisted.userInputRequests[0].beforeItemIndex, 3);
    assert.deepEqual(persisted.additionalUserInputPositions, [{ beforeItemIndex: 2, itemId: steer.uuid },
      ...(twice ? [{ beforeItemIndex: 3, itemId: second.uuid }] : [])]);
    await host.close(); host = await start();
    const first = await read('?limit=1');
    assert.deepEqual(first.turns.map(turn => turn.id), [next.uuid]);
    const older = await read('?limit=1&cursor=' + first.nextCursor);
    assert.deepEqual(older.turns, [owner]);
    assert.deepEqual(await readFile(transcript), before);
  });
}

test('accepted ACP steering persists the live item boundary and later publishes native identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-acp-steer-'));
  const directory = join(root, 'state'), adapter = join(root, 'adapter.mjs'), threadId = randomUUID();
  await writeFile(adapter, `#!${process.execPath}
import { createInterface } from 'node:readline';
const sessionId = ${JSON.stringify(threadId)};
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const update = (messageId, text) => send({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } });
let promptId;
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'session/prompt') { promptId = m.id; update('before', 'Before steer'); return; }
  if (m.method === '_session/steering') {
    send({ id: m.id, result: { outcome: 'injected' } });
    update('after', 'After steer');
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ id: m.id, result: m.method === 'session/new' ? { sessionId } : {} });
});
`, { mode: 0o700 });
  const host = await startClaudeAcpHost({ directory, workspace: root, command: adapter, port: 0 });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const id = randomUUID(), turnId = randomUUID(), steerId = randomUUID(), url = `http://127.0.0.1:${host.port}/sessions/${id}`;
  const submit = (id, prompt) => fetch(url + '/turns', { method: 'POST', body: JSON.stringify({ id, prompt, cwd: root }) });
  const read = async () => (await (await fetch(url)).json()).turns[0];
  assert.equal((await submit(turnId, 'start')).status, 200);
  for (let i = 0; i < 100 && !(await read()).items.length; i++) await delay(10);
  assert.equal((await submit(steerId, 'follow up')).status, 200);
  assert.equal((await submit(steerId, 'follow up')).status, 200);
  for (let i = 0; i < 100 && (await read()).status === 'running'; i++) await delay(10);
  const turn = await read();
  assert.equal(turn.status, 'completed');
  assert.deepEqual(turn.items.map(item => item.text), ['Before steer', 'After steer']);
  assert.deepEqual(turn.additionalUserInputs, ['follow up']);
  assert.deepEqual(turn.additionalUserInputPositions, [{ beforeItemIndex: 1 }]);
  assert.deepEqual(JSON.parse(await readFile(join(directory, id + '.json'), 'utf8')).turns[0].additionalUserInputPositions,
    turn.additionalUserInputPositions);
  const etag = (await fetch(url)).headers.get('etag');
  const project = join(root, 'claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(project, { recursive: true });
  const rows = [
    { type: 'user', message: { content: 'start' } },
    { type: 'assistant', message: { id: 'before', content: [{ type: 'text', text: 'Before steer' }] } },
    { type: 'user', message: { content: 'follow up' } },
    { type: 'assistant', message: { id: 'after', content: [{ type: 'text', text: 'After steer' }] } },
  ].map(row => ({ ...row, uuid: randomUUID(), sessionId: threadId }));
  await writeFile(join(project, threadId + '.jsonl'), rows.map((row, index) => JSON.stringify({ ...row,
    parentUuid: rows[index - 1]?.uuid ?? null }) + '\n').join(''));
  const response = await fetch(url, { headers: { 'if-none-match': etag } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).turns[0].additionalUserInputPositions, [{ beforeItemIndex: 1, itemId: rows[2].uuid }]);
});

test('interleaved notification replies stay on their native parent branches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-parent-'));
  try {
    const cwd = join(root, 'workspace'), sessionId = randomUUID();
    const project = join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(project, { recursive: true });
    const row = (type, content, parentUuid, extra = {}) => ({ type, cwd, sessionId, uuid: randomUUID(), parentUuid,
      timestamp: '2026-01-01T00:00:00Z', message: { content }, ...extra });
    const question = row('user', 'ordinary question');
    const notice = row('user', '<task-notification>task finished</task-notification>', question.uuid, { turnOrigin: 'task_notification' });
    const answer = row('assistant', 'ordinary answer', question.uuid);
    const next = row('user', 'next question', answer.uuid);
    const noticeReply = row('assistant', 'notification reply', notice.uuid);
    const nextReply = row('assistant', 'next answer', next.uuid);
    await writeFile(join(project, sessionId + '.jsonl'), [question, notice, answer, next, noticeReply, nextReply].map(x => JSON.stringify(x) + '\n').join(''));
    const { turns } = await readClaudeNativeHistory(root, cwd, sessionId);
    assert.deepEqual(turns.map(turn => [turn.prompt, turn.items.map(item => item.text)]),
      [['ordinary question', ['ordinary answer']], ['next question', ['next answer']]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('proven local command stderr is excluded from the title while user quotes survive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-stderr-'));
  try {
    const cwd = join(root, 'workspace'), sessionId = randomUUID();
    const project = join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(project, { recursive: true });
    const user = (content, parentUuid, isMeta) => ({ type: 'user', cwd, sessionId, uuid: randomUUID(), parentUuid, isMeta, message: { content } });
    const caveat = user('<local-command-caveat>local only</local-command-caveat>', null, true);
    const command = user('<command-name>/clear</command-name><command-message>clear</command-message>', caveat.uuid);
    const stderr = user('<local-command-stderr>failed</local-command-stderr>', command.uuid);
    const question = user('first ordinary question', stderr.uuid);
    const quote = user('<local-command-stderr>user quote</local-command-stderr>', question.uuid);
    await writeFile(join(project, sessionId + '.jsonl'), [caveat, command, stderr, question, quote].map(x => JSON.stringify(x) + '\n').join(''));
    const history = await readClaudeNativeHistory(root, cwd, sessionId);
    assert.equal(history.title, question.message.content);
    assert.deepEqual(history.turns.map(turn => turn.prompt), [question.message.content, quote.message.content]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('active native import skips local commands and follows live terminal history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-active-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const registry = join(config, 'sessions'), nativeId = randomUUID(), webId = randomUUID();
  const transcript = join(project, nativeId + '.jsonl'), token = 'x'.repeat(40), previous = process.env.CLAUDE_CONFIG_DIR;
  let host, child, exited;
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(registry);
    const row = (type, content, extra = {}) => ({ type, uuid: randomUUID(), cwd: workspace, sessionId: nativeId,
      timestamp: new Date().toISOString(), message: { role: type, content }, ...extra });
    const caveat = row('user', '<local-command-caveat>local only</local-command-caveat>', { isMeta: true });
    const command = row('user', '<command-name>/clear</command-name><command-message>clear</command-message>', { parentUuid: caveat.uuid });
    const stdout = row('user', '<local-command-stdout>done</local-command-stdout>', { parentUuid: command.uuid });
    const skill = row('user', 'Base directory for this skill: /example', { isMeta: true });
    const user = row('user', 'real question');
    const quoted = row('user', '请分析 <system-reminder>示例</system-reminder>', { parentUuid: user.uuid });
    const tagOnly = row('user', '<system-reminder>用户引用</system-reminder>', { parentUuid: quoted.uuid });
    const stdoutQuote = row('user', '<local-command-stdout>用户引用</local-command-stdout>', { parentUuid: tagOnly.uuid });
    await writeFile(transcript, [caveat, command, stdout, skill, user, quoted, tagOnly, stdoutQuote].map(x => JSON.stringify(x) + '\n').join(''));
    const parsed = await readClaudeNativeHistory(config, workspace, nativeId);
    assert.equal(parsed.title, 'real question');
    assert.deepEqual(parsed.turns.map(t => t.prompt), ['real question', quoted.message.content, tagOnly.message.content, stdoutQuote.message.content]);
    child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    exited = once(child, 'exit');
    const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
    const pidFile = join(registry, child.pid + '.json');
    const registryRow = JSON.stringify({ pid: child.pid, sessionId: nativeId, procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] });
    await writeFile(pidFile, registryRow);
    process.env.CLAUDE_CONFIG_DIR = config;
    const start = () => startClaudeAcpHost({ directory: state, workspace, localToken: token, port: 0 });
    host = await start();
    const req = (path, body, etag) => fetch(`http://127.0.0.1:${host.port}${path}`, { headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json', ...(etag && { 'if-none-match': etag }) }, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.equal((await req(`/sessions/${webId}/import`, { sourceNativeId: nativeId })).status, 200);
    const first = await req(`/sessions/${webId}`), etag = first.headers.get('etag');
    assert.equal((await first.json()).claudeTerminal.status, 'occupied');
    assert.equal((await req(`/sessions/${webId}`, undefined, etag)).status, 304);
    await host.close();
    const stateFile = join(state, webId + '.json');
    const legacy = JSON.parse(await readFile(stateFile, 'utf8'));
    delete legacy.writer;
    legacy.turns.unshift({ ...legacy.turns[0], id: caveat.uuid, prompt: caveat.message.content });
    legacy.turns.unshift({ ...legacy.turns[0], id: skill.uuid, prompt: skill.message.content });
    await writeFile(stateFile, JSON.stringify(legacy));
    host = await start();
    const upgraded = await (await req(`/sessions/${webId}`)).json();
    assert.equal(upgraded.claudeTerminal.status, 'occupied');
    assert.deepEqual(upgraded.turns.map(t => t.prompt), ['real question', quoted.message.content, tagOnly.message.content, stdoutQuote.message.content]);
    await host.close();
    const stale = JSON.parse(await readFile(stateFile, 'utf8'));
    stale.writer = { mode: 'cocell', headUuid: stdoutQuote.uuid, headConfirmed: true };
    await writeFile(stateFile, JSON.stringify(stale));
    host = await start();
    assert.equal((await req(`/sessions/${webId}/turns`, { id: randomUUID(), cwd: workspace, prompt: 'blocked' })).status, 409);
    assert.equal((await (await req(`/sessions/${webId}`)).json()).claudeTerminal.status, 'occupied');
    await writeFile(pidFile, '{');
    const unknown = await req(`/sessions/${webId}/turns`, { id: randomUUID(), cwd: workspace, prompt: 'blocked' });
    assert.equal(unknown.status, 409);
    assert.equal((await unknown.json()).code, 'ACTIVITY_UNKNOWN');
    assert.deepEqual((await (await req(`/sessions/${webId}`)).json()).claudeTerminal, { status: 'unknown' });
    await writeFile(pidFile, registryRow);
    const reply = row('assistant', [{ type: 'text', text: 'answer' }], { parentUuid: stdoutQuote.uuid });
    const next = row('user', 'terminal question', { parentUuid: reply.uuid });
    const answer = row('assistant', [{ type: 'text', text: 'terminal answer' }], { parentUuid: next.uuid });
    await appendFile(transcript, [reply, next, answer].map(x => JSON.stringify(x) + '\n').join(''));
    const changed = await req(`/sessions/${webId}`, undefined, etag);
    assert.equal(changed.status, 200);
    let snapshot = await changed.json();
    assert.deepEqual(snapshot.turns.map(t => t.prompt), ['real question', quoted.message.content, tagOnly.message.content, stdoutQuote.message.content, 'terminal question']);
    assert.equal(snapshot.turns.at(-1).items[0].text, 'terminal answer');
    child.kill('SIGTERM');
    await exited;
    snapshot = await (await req(`/sessions/${webId}`)).json();
    assert.deepEqual(snapshot.claudeTerminal, { status: 'idle' });
    assert.deepEqual(snapshot.turns.map(t => t.prompt), ['real question', quoted.message.content, tagOnly.message.content, stdoutQuote.message.content, 'terminal question']);
  } finally {
    child?.kill();
    await exited;
    await host?.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('completed notifications deduplicate UUIDs and native message IDs while keeping new replies', () => {
  const message = id => ({ type: 'agent_message', id: 'agent_message_chunk:' + id });
  const saved = [{ id: 'web', items: [message('already-visible')] }];
  const pending = [
    { id: 'notification', items: [message('already-visible'), message('new-reply')] },
    { id: 'notification', items: [message('duplicate-uuid')] },
    { id: 'other', items: [message('new-reply'), message('other-reply')] },
  ];
  assert.deepEqual(unmappedClaudeNotifications(saved, pending), [
    { id: 'notification', items: [message('new-reply')] },
    { id: 'other', items: [message('other-reply')] },
  ]);
});

test('local Claude import projects native history and reloads after terminal exit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-native-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const nativeId = randomUUID(), wrongId = randomUUID(), webId = randomUUID(), otherId = randomUUID();
  const transcript = join(project, nativeId + '.jsonl'), adapter = join(root, 'adapter.mjs');
  const calls = join(root, 'adapter-calls'), registry = join(config, 'sessions');
  const token = 'x'.repeat(40), previousConfig = process.env.CLAUDE_CONFIG_DIR;
  let host;
  const terminals = [];
  const fsPromises = createRequire(import.meta.url)('node:fs/promises');
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(registry);
    const rows = [
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'old question' } },
      { type: 'assistant', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }, { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'pwd' } }] } },
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: '/workspace' }] } },
    ];
    rows[1].parentUuid = rows[0].uuid;
    rows[2].parentUuid = rows[1].uuid;
    const notification = (task, second, parentUuid) => {
      const row = { cwd: workspace, sessionId: nativeId };
      const input = { ...row, type: 'user', uuid: randomUUID(), parentUuid, turnOrigin: 'task_notification',
        timestamp: `2026-01-01T00:00:${second}Z`, message: { role: 'user', content: `<task-notification><task-id>${task}</task-id><status>completed</status><result>raw</result></task-notification>` } };
      const reply = { ...row, type: 'assistant', uuid: randomUUID(), parentUuid: input.uuid, timestamp: input.timestamp,
        message: { id: 'msg-' + task, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished ' + task }] } };
      return [input, reply, { ...reply, uuid: randomUUID(), parentUuid: reply.uuid }];
    };
    const encode = records => records.map(record => JSON.stringify(record) + '\n').join('');
    const first = notification('before', '03', rows.at(-1).uuid);
    rows.push(...first);
    await writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    await writeFile(join(project, wrongId + '.jsonl'), JSON.stringify({ ...rows[0], cwd: root }) + '\n');
    const before = createHash('sha256').update(await readFile(transcript)).digest('hex');
    await writeFile(adapter, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const cwd = ${JSON.stringify(workspace)};
const sessionId = ${JSON.stringify(nativeId)};
const transcript = ${JSON.stringify(transcript)};
let parentUuid, waitingPrompt;
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === 'fixture-question' && !m.method) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: waitingPrompt, result: { stopReason: 'end_turn' } }) + '\\n');
    return;
  }
  appendFileSync(${JSON.stringify(calls)}, m.method + (m.method === 'session/set_mode' ? ':' + m.params.modeId : '') + '\\n');
  let result = {};
  if (m.method === 'session/list') result = { sessions: [
    { sessionId, cwd, title: 'Native', updatedAt: '2026-01-01T00:00:00Z' },
    { sessionId: ${JSON.stringify(wrongId)}, cwd },
  ] };
  if (m.method === 'session/load') {
    parentUuid = readFileSync(transcript, 'utf8').trim().split('\\n').map(JSON.parse).at(-1).uuid;
    const stat = readFileSync('/proc/self/stat', 'utf8');
    writeFileSync(${JSON.stringify(registry)} + '/' + process.pid + '.json', JSON.stringify({
      pid: process.pid, sessionId, procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
    }));
  }
  if (m.method === 'session/prompt') {
    const uuid = randomUUID();
    appendFileSync(transcript, JSON.stringify({ cwd, sessionId, uuid, parentUuid, type: 'user',
      timestamp: new Date().toISOString(), message: { content: m.params.prompt[0].text } }) + '\\n');
    parentUuid = uuid;
    result = { stopReason: 'end_turn' };
    if (m.params.prompt[0].text === 'web continuation') {
      const update = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
        params: { sessionId, update: value } }) + '\\n');
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'msg-web', content: { type: 'text', text: 'Checking' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'web-shell', name: 'Bash', rawInput: { command: 'pwd' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'web-conflict', name: 'Read', rawInput: { path: 'web' } });
    }
    if (['web continuation', 'running conflict'].includes(m.params.prompt[0].text)) {
      waitingPrompt = m.id;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'fixture-question', method: 'elicitation/create',
        params: { requestedSchema: { properties: { response: { title: 'Continue?' } } } } }) + '\\n');
      return;
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`, { mode: 0o755 });
    process.env.CLAUDE_CONFIG_DIR = config;
    const claudeBinary = join(root, 'claude');
    await copyFile(process.execPath, claudeBinary);
    const start = () => startClaudeAcpHost({ directory: state, workspace, command: adapter, claude: claudeBinary, localToken: token, port: 0 });
    host = await start();
    const request = (path, body) => fetch(`http://127.0.0.1:${host.port}${path}`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const listed = await (await request('/conversations/list', {})).json();
    assert.equal(listed.conversations.length, 1);
    assert.equal(listed.conversations[0].nativeId, nativeId);
    assert.equal((await request(`/sessions/${otherId}/import`, { sourceNativeId: wrongId })).status, 404);
    const imported = await request(`/sessions/${webId}/import`, { sourceNativeId: nativeId });
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).nativeId, nativeId);
    assert.equal((await request(`/sessions/${webId}/import`, { sourceNativeId: nativeId })).status, 200);
    assert.equal((await request(`/sessions/${otherId}/import`, { sourceNativeId: nativeId })).status, 409);
    const read = () => fetch(`http://127.0.0.1:${host.port}/sessions/${webId}`, { headers: { authorization: 'Bearer ' + token } }).then(response => response.json());
    const snapshot = await read();
    assert.equal(snapshot.threadId, nativeId);
    assert.equal(snapshot.turns[0].prompt, 'old question');
    assert.equal(snapshot.turns[0].items[0].text, 'old answer');
    assert.equal(snapshot.turns[0].items[1].aggregated_output, '/workspace');
    assert.deepEqual(snapshot.turns.filter(turn => turn.id === first[0].uuid).map(turn =>
      [turn.turnOrigin, turn.prompt, turn.items.map(item => item.id)]),
    [['task_notification', '后台任务通知 · before · 已完成', ['agent_message_chunk:msg-before']]]);
    await host.close();
    const stateFile = join(state, webId + '.json');
    const legacy = JSON.parse(await readFile(stateFile, 'utf8'));
    legacy.turns.push({ ...snapshot.turns[1], turnOrigin: undefined, prompt: '<task-notification>legacy' });
    await writeFile(stateFile, JSON.stringify(legacy));
    host = await start();
    assert.equal((await request(`/sessions/${webId}/import`, { sourceNativeId: nativeId })).status, 200);
    assert.equal(createHash('sha256').update(await readFile(transcript)).digest('hex'), before);
    const later = notification('after', '05', first.at(-1).uuid);
    await appendFile(transcript, encode(later));
    const tail = await readFile(transcript);
    assert.deepEqual((await read()).turns.filter(turn => turn.turnOrigin === 'task_notification').map(turn => turn.id),
      [first[0].uuid, later[0].uuid]);
    assert.deepEqual(await readFile(transcript), tail);
    assert.ok(!(await readFile(calls, 'utf8')).includes('session/load'));
    const prompt = { id: randomUUID(), cwd: workspace, prompt: 'web continuation' };
    const turn = () => request(`/sessions/${webId}/turns`, prompt);
    assert.equal((await turn()).status, 200);
    let webQuestion;
    for (let i = 0; i < 100 && !webQuestion; i++) {
      webQuestion = (await read()).turns.find(value => value.id === prompt.id)?.userInputRequests?.[0];
      if (!webQuestion) await delay(10);
    }
    assert.ok(webQuestion);
    assert.equal(webQuestion.beforeItemIndex, 3, 'the question stays after the tool calls that triggered it');
    assert.ok((await readFile(calls, 'utf8')).includes('session/set_mode:bypassPermissions'),
      'WSL web workers use the same non-interactive permission mode as Sandbox workers');
    assert.equal((await request(`/sessions/${webId}/answers`, { cwd: workspace, ownerTurnId: prompt.id,
      requestId: webQuestion.id, answers: ['yes'] })).status, 200);
    for (let i = 0; i < 100 && (await read()).turns.at(-1).status === 'running'; i++) await delay(15);
    const web = await read();
    assert.equal(web.turns.at(-1).status, 'completed');
    assert.deepEqual(web.claudeTerminal, { status: 'idle' }, 'the CoCell worker does not count as a terminal');
    const webHead = JSON.parse((await readFile(transcript, 'utf8')).trim().split('\n').at(-1));
    assert.equal(webHead.parentUuid, later.at(-1).uuid);
    await t.test('a dispatched web input has one native-linked turn', () => {
      const matches = web.turns.filter(turn => turn.prompt === prompt.prompt);
      assert.deepEqual(matches.map(turn => [turn.id, turn.nativeTurnId]), [[prompt.id, webHead.uuid]]);
    });
    await t.test('stop before native head inspection finishes never dispatches the prompt', async () => {
      const beforeStop = await readFile(transcript);
      const callsBeforeStop = await readFile(calls, 'utf8');
      const open = fsPromises.open;
      const { promise: inspecting, resolve: entered } = Promise.withResolvers();
      const { promise: resumed, resolve: resume } = Promise.withResolvers();
      let inspections = 0;
      fsPromises.open = async (path, ...args) => {
        if (path === transcript && ++inspections === 2) {
          fsPromises.open = open;
          syncBuiltinESMExports();
          entered();
          await resumed;
        }
        return open(path, ...args);
      };
      syncBuiltinESMExports();
      const id = randomUUID();
      try {
        assert.equal((await request(`/sessions/${webId}/turns`, { id, cwd: workspace, prompt: 'stop before dispatch' })).status, 200);
        await Promise.race([inspecting, delay(3000, undefined, { ref: false }).then(() => assert.fail('head inspection did not start'))]);
        assert.equal((await request(`/sessions/${webId}/stop`, {})).status, 200);
        resume();
        let stopped;
        for (let i = 0; i < 100; i++) {
          stopped = (await read()).turns.find(turn => turn.id === id);
          if (stopped?.status !== 'running') break;
          await delay(15);
        }
        assert.equal(stopped?.status, 'cancelled');
        assert.equal((await readFile(calls, 'utf8')).split('session/prompt').length, callsBeforeStop.split('session/prompt').length);
        assert.deepEqual(await readFile(transcript), beforeStop);
      } finally {
        fsPromises.open = open;
        syncBuiltinESMExports();
        resume();
      }
    });
    const reattach = terminateExternal => request(`/sessions/${webId}/reattach`, { terminateExternal });
    const launchTerminal = async (binary = process.execPath, { ignoreTerm = false } = {}) => {
      const child = spawn(binary, ['-e', `
        ${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}
        console.log('ready'); setInterval(() => {}, 1000);
      `], { stdio: ['ignore', 'pipe', 'ignore'] });
      const exited = once(child, 'exit');
      terminals.push({ child, exited });
      await once(child.stdout, 'data');
      const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
      const pidFile = join(registry, child.pid + '.json');
      const row = { pid: child.pid, sessionId: nativeId, procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
      const register = overrides => writeFile(pidFile, JSON.stringify({ ...row, ...overrides }));
      await register();
      return { child, exited, register };
    };
    const countLoads = async () => (await readFile(calls, 'utf8')).split('session/load').length - 1;
    const cli = { ...webHead, uuid: randomUUID(), parentUuid: later.at(-1).uuid, message: { content: 'resumed on web' } };
    const blockedPrompt = { ...prompt, id: randomUUID(), prompt: 'must never be replayed' };
    const terminal = await launchTerminal(claudeBinary);
    await copyFile(process.execPath, claudeBinary + '.new');
    await rename(claudeBinary + '.new', claudeBinary);
    const occupied = (await read()).claudeTerminal;
    assert.equal(occupied.status, 'occupied');
    assert.match(occupied.terminateExternal, /^[a-f0-9]{64}$/);
    assert.equal((await request(`/sessions/${webId}/turns`, blockedPrompt)).status, 409);
    assert.equal((await reattach()).status, 400);
    assert.equal(terminal.child.kill(0), true);
    for (const mismatch of [{ sessionId: wrongId }, { procStart: '0' }, { procStart: undefined }]) {
      await terminal.register(mismatch);
      assert.equal((await reattach(occupied.terminateExternal)).status, 409);
      assert.equal(terminal.child.kill(0), true);
    }
    await terminal.register();
    await t.test('the session and process start are rechecked immediately before signalling', async () => {
      const open = fsPromises.open;
      let observations = 0;
      fsPromises.open = async (path, ...args) => {
        if (path === join(registry, terminal.child.pid + '.json') && ++observations === 2)
          await terminal.register({ sessionId: wrongId });
        return open(path, ...args);
      };
      syncBuiltinESMExports();
      try {
        assert.equal((await reattach(occupied.terminateExternal)).status, 409);
        assert.equal(terminal.child.kill(0), true);
      } finally {
        fsPromises.open = open;
        syncBuiltinESMExports();
        await terminal.register();
      }
    });
    await appendFile(transcript, encode([cli]));
    const loadsBefore = await countLoads();
    const result = await reattach(occupied.terminateExternal);
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).claudeTerminal, { status: 'idle' });
    assert.deepEqual(await terminal.exited, [null, 'SIGTERM']);
    assert.equal(await countLoads(), loadsBefore);
    assert.equal((await read()).turns.some(turn => turn.id === blockedPrompt.id), false);

    const nextId = randomUUID();
    const next = await request(`/sessions/${webId}/turns`, { ...prompt, id: nextId, prompt: 'resumed on web' });
    assert.equal(next.status, 200);
    for (let i = 0; i < 100 && (await read()).turns.find(turn => turn.id === nextId)?.status === 'running'; i++) await delay(15);
    assert.equal(await countLoads(), loadsBefore + 1);
    const resumed = (await read()).turns;
    assert.equal(resumed.find(turn => turn.id === nextId)?.status, 'completed');
    const nextNative = JSON.parse((await readFile(transcript, 'utf8')).trim().split('\n').at(-1));
    assert.equal(nextNative.parentUuid, cli.uuid);
    assert.deepEqual(new Set(resumed.filter(value => value.prompt === 'resumed on web').map(value => value.id)), new Set([cli.uuid, nextId]));
    let saved;
    for (let i = 0; i < 100; i++) {
      saved = JSON.parse(await readFile(stateFile, 'utf8'));
      if (saved.turns.find(value => value.id === nextId)?.status === 'completed') break;
      await delay(15);
    }
    assert.equal(saved.turns.find(value => value.id === nextId).nativeTurnId, nextNative.uuid);
    assert.equal(saved.writer, undefined);
    const olderPage = await fetch(`http://127.0.0.1:${host.port}/sessions/${webId}?limit=20&cursor=before:${nextNative.uuid}`,
      { headers: { authorization: 'Bearer ' + token } }).then(response => response.json());
    assert.ok(olderPage.turns.some(turn => turn.id === cli.uuid), 'an earlier cursor can still name the native UUID');

    await t.test('failed history validation after exit blocks a new web prompt', async () => {
      const terminal = await launchTerminal(process.execPath, { ignoreTerm: true });
      const { terminateExternal } = (await read()).claudeTerminal;
      const bytes = await readFile(transcript);
      const before = await readFile(calls, 'utf8');
      try {
        await appendFile(transcript, '{');
        const rejected = await reattach(terminateExternal);
        assert.equal(rejected.status, 409);
        assert.equal((await rejected.json()).code, 'ACTIVITY_UNKNOWN');
        assert.deepEqual(await terminal.exited, [null, 'SIGKILL']);
        const send = await request(`/sessions/${webId}/turns`, blockedPrompt);
        assert.equal(send.status, 409);
        assert.equal((await send.json()).code, 'ACTIVITY_UNKNOWN');
        assert.equal(await readFile(calls, 'utf8'), before);
      } finally { await writeFile(transcript, bytes); }
    });

    const runningId = randomUUID();
    assert.equal((await request(`/sessions/${webId}/turns`, { ...prompt, id: runningId, prompt: 'running conflict' })).status, 200);
    for (let i = 0; i < 100 && !(await read()).turns.find(value => value.id === runningId)?.userInputRequests?.length; i++) await delay(10);
    const question = (await read()).turns.find(value => value.id === runningId)?.userInputRequests?.[0];
    assert.ok(question);
    const conflict = await launchTerminal();
    await appendFile(transcript, encode(Array.from({ length: 5 }, (_, i) => ({ ...cli, uuid: randomUUID(),
      parentUuid: cli.uuid, timestamp: new Date(Date.now() + (i + 1) * 1000).toISOString(), message: { content: `terminal ${i}` } }))));
    const livePage = await (await fetch(`http://127.0.0.1:${host.port}/sessions/${webId}?limit=2`,
      { headers: { authorization: 'Bearer ' + token } })).json();
    assert.ok(livePage.turns.some(value => value.id === runningId), 'active web turn survives a terminal history burst');
    assert.equal(livePage.claudeTerminal.status, 'occupied');
    assert.equal((await reattach(livePage.claudeTerminal.terminateExternal)).status, 409);
    assert.equal(conflict.child.kill(0), true);
    const answer = await request(`/sessions/${webId}/answers`, { cwd: workspace, ownerTurnId: runningId, requestId: question.id, answers: ['yes'] });
    assert.equal(answer.status, 200, 'an existing blocking question can finish its active turn');
    conflict.child.kill('SIGTERM');
    await conflict.exited;
    for (let i = 0; i < 100 && (await read()).turns.find(value => value.id === runningId)?.status === 'running'; i++) await delay(15);
    assert.equal((await read()).turns.find(value => value.id === runningId)?.status, 'completed');
    await t.test('linked history supplements verified items and keeps ACP state', async () => {
      const earlier = web.turns.find(value => value.id === prompt.id);
      assert.deepEqual(earlier.items.map(item => item.id), ['agent_thought_chunk:msg-web', 'web-shell', 'web-conflict']);
      assert.equal(earlier.userInputRequests[0].status, 'answered');
      const record = (type, parentUuid, content, id) => ({ ...webHead, type, uuid: randomUUID(), parentUuid,
        message: { id, content } });
      const assistant = record('assistant', webHead.uuid, [
        { type: 'thinking', thinking: 'Checking the workspace' },
        { type: 'text', text: 'Here is the native answer' },
        { type: 'tool_use', id: 'web-shell', name: 'Bash', input: { command: 'pwd' } },
        { type: 'tool_use', id: 'web-conflict', name: 'Bash', input: { command: 'native' } },
        { type: 'tool_use', id: 'native-read', name: 'Read', input: { path: 'file' } },
      ], 'msg-web');
      const result = record('user', assistant.uuid, [
        { type: 'tool_result', tool_use_id: 'web-shell', content: '/workspace' },
        { type: 'tool_result', tool_use_id: 'web-shell', content: '/workspace' },
        { type: 'tool_result', tool_use_id: 'web-conflict', content: 'conflicting tool' },
        { type: 'tool_result', tool_use_id: 'native-read', content: 'file content' },
      ]);
      const unrelated = record('user', webHead.uuid, [
        { type: 'tool_result', tool_use_id: 'web-shell', content: 'unrelated branch' },
      ]);
      await appendFile(transcript, encode([assistant, result, unrelated]));
      const bytes = await readFile(transcript);
      const after = await read();
      const matches = after.turns.filter(value => value.prompt === prompt.prompt);
      const { items: earlierItems, ...earlierMetadata } = earlier;
      assert.deepEqual(matches.map(({ items, ...metadata }) => metadata), [{
        ...earlierMetadata, userInputRequests: [{ ...earlier.userInputRequests[0], beforeItemIndex: 5 }],
      }]);
      assert.deepEqual(matches[0].items, [
        { ...earlierItems[0], text: 'Checking the workspace' },
        { id: `${assistant.uuid}-1`, type: 'agent_message', text: 'Here is the native answer' },
        { ...earlierItems[1], status: 'completed', aggregated_output: '/workspace' },
        { id: 'native-read', type: 'mcp_tool_call', server: 'claude', tool: 'Read', arguments: { path: 'file' },
          status: 'completed', result: { content: [{ type: 'text', text: 'file content' }] } },
        earlierItems[2],
      ]);
      assert.deepEqual(await readFile(transcript), bytes);
    });
  } finally {
    for (const { child, exited } of terminals) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    await host?.close();
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    await rm(root, { recursive: true, force: true });
  }

});

test('a paged local history remains readable above the connector response threshold', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-pages-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const nativeId = randomUUID(), webId = randomUUID(), token = 'x'.repeat(40), previous = process.env.CLAUDE_CONFIG_DIR;
  let host;
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(join(config, 'sessions'));
    const rows = Array.from({ length: 30 }, (_, i) => {
      const uuid = randomUUID(), stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      return [{ type: 'user', uuid, cwd: workspace, sessionId: nativeId, timestamp: stamp, message: { content: `question ${i}` } },
        { type: 'assistant', uuid: randomUUID(), parentUuid: uuid, cwd: workspace, sessionId: nativeId, timestamp: stamp,
          message: { content: [{ type: 'text', text: `${i}:` + 'a'.repeat(300000) }] } }];
    }).flat();
    await writeFile(join(project, nativeId + '.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
    process.env.CLAUDE_CONFIG_DIR = config;
    host = await startClaudeAcpHost({ directory: state, workspace, localToken: token, port: 0 });
    const req = (path, body) => fetch(`http://127.0.0.1:${host.port}${path}`, { headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json' }, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    assert.equal((await req(`/sessions/${webId}/import`, { sourceNativeId: nativeId })).status, 200);
    let cursor, turns = [];
    do {
      const query = new URLSearchParams({ limit: '5', ...(cursor && { cursor }) });
      const response = await req(`/sessions/${webId}?${query}`);
      const text = await response.text();
      assert.ok(Buffer.byteLength(text) < 8 * 1024 * 1024, 'each response is below the connector limit');
      const page = JSON.parse(text);
      turns.unshift(...page.turns); cursor = page.nextCursor;
    } while (cursor);
    assert.equal(turns.length, 30);
    assert.equal(turns[0].prompt, 'question 0');
    assert.equal(turns.at(-1).items[0].text.length, 300003);
    const current = () => req(`/sessions/${webId}?limit=5`).then(response => response.json());
    const before = await current();
    const input = { ...rows[0], uuid: randomUUID(), parentUuid: rows[0].uuid, turnOrigin: 'task_notification',
      message: { content: '<task-notification><task-id>late</task-id><status>completed</status></task-notification>' } };
    const reply = { ...rows[1], uuid: randomUUID(), parentUuid: input.uuid,
      message: { id: 'msg-late', stop_reason: 'end_turn', content: [{ type: 'text', text: 'late notification' }] } };
    await appendFile(join(project, nativeId + '.jsonl'), [input, reply].map(row => JSON.stringify(row) + '\n').join(''));
    const after = await current();
    assert.deepEqual(after.turns, before.turns);
    assert.equal(after.nextCursor, before.nextCursor);
    assert.match(after.historyRevision, /^[a-f0-9]{64}$/);
    assert.notEqual(after.historyRevision, before.historyRevision);
  } finally {
    await host?.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});


test('native transcript remains readable after exceeding the old 64 MiB file limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-long-file-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), nativeId = randomUUID();
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true });
    const common = { cwd: workspace, sessionId: nativeId, timestamp: new Date().toISOString() };
    await writeFile(join(project, nativeId + '.jsonl'), [
      { ...common, type: 'system', uuid: randomUUID(), data: 'x'.repeat(65 * 1024 * 1024) },
      { ...common, type: 'user', uuid: randomUUID(), message: { content: 'still readable' } },
    ].map(row => JSON.stringify(row) + '\n').join(''));
    const history = await readClaudeNativeHistory(config, workspace, nativeId);
    assert.equal(history.turns[0].prompt, 'still readable');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('legacy writer fields do not block web submissions or trigger a startup rewrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-legacy-head-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const nativeId = randomUUID(), webId = randomUUID(), h0 = randomUUID(), h1 = randomUUID(), token = 'x'.repeat(40);
  const previous = process.env.CLAUDE_CONFIG_DIR;
  let host;
  const stateFile = join(state, webId + '.json');
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(join(config, 'sessions')); await mkdir(state);
    const now = new Date().toISOString();
    await writeFile(join(project, nativeId + '.jsonl'), [
      { type: 'user', uuid: h0, cwd: workspace, sessionId: nativeId, timestamp: now, message: { content: 'original' } },
      { type: 'user', uuid: h1, parentUuid: h0, cwd: workspace, sessionId: nativeId, timestamp: now, message: { content: 'web write' } },
    ].map(row => JSON.stringify(row) + '\n').join(''));
    await writeFile(stateFile, JSON.stringify({ id: webId, cwd: workspace, threadId: nativeId,
      turns: [{ id: randomUUID(), prompt: 'web write', images: [], status: 'completed', items: [], startedAt: now }],
      writer: { mode: 'terminal', headUuid: h0 } }));
    const original = await readFile(stateFile);
    process.env.CLAUDE_CONFIG_DIR = config;
    host = await startClaudeAcpHost({ directory: state, workspace, localToken: token, port: 0 });
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    const path = `http://127.0.0.1:${host.port}/sessions/${webId}`;
    assert.deepEqual((await (await fetch(path, { headers })).json()).claudeTerminal, { status: 'idle' });
    assert.deepEqual(await readFile(stateFile), original);
    const response = await fetch(path + '/turns', { method: 'POST', headers,
      body: JSON.stringify({ id: randomUUID(), cwd: workspace, prompt: 'web can continue' }) });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).writer, undefined);
  } finally {
    await host?.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('a user can submit a complete command-shaped example without provenance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-command-quote-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), nativeId = randomUUID();
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true });
    const text = '  <command-name>/clear</command-name><command-message>clear</command-message>\n';
    await writeFile(join(project, nativeId + '.jsonl'), JSON.stringify({ type: 'user', uuid: randomUUID(), cwd: workspace,
      sessionId: nativeId, timestamp: new Date().toISOString(), message: { content: text } }) + '\n');
    assert.equal((await readClaudeNativeHistory(config, workspace, nativeId)).turns[0].prompt, text);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('ACP patches finish the owning tool across prompts without confusing reused IDs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-acp-tools-'));
  const directory = join(root, 'state'), adapter = join(root, 'adapter.mjs');
  const call = (toolCallId, command) => ({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', rawInput: { command } });
  const result = (toolCallId, rawOutput, status = 'completed') => ({ sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput });
  const frames = [
    [call('late', 'pwd'), call('shared', 'first command'), result('shared', 'first result')],
    [result('late', '/tmp'), result('late', '/t'), result('late', 'conflict', 'failed'),
      call('shared', 'second command'), result('shared', 'ambiguous')],
  ];
  await writeFile(adapter, `#!${process.execPath}
import { createInterface } from 'node:readline';
const sessionId = '${randomUUID()}', frames = ${JSON.stringify(frames)};
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'session/prompt') {
    for (const update of frames.shift()) send({ method: 'session/update', params: { sessionId, update } });
    return send({ id: m.id, result: { stopReason: 'end_turn' } });
  }
  send({ id: m.id, result: m.method === 'session/new' ? { sessionId } : {} });
});
`, { mode: 0o700 });
  const host = await startClaudeAcpHost({ directory, workspace: root, command: adapter, port: 0 });
  t.after(async () => { await host.close(); await rm(root, { recursive: true, force: true }); });
  const session = randomUUID(), url = `http://127.0.0.1:${host.port}/sessions/${session}`;
  const saved = async () => JSON.parse(await readFile(join(directory, session + '.json'), 'utf8'));
  for (const prompt of ['first', 'second']) {
    const id = randomUUID();
    assert.equal((await fetch(url + '/turns', { method: 'POST', body: JSON.stringify({ id, prompt, cwd: root }) })).status, 200);
    const read = async () => (await saved()).turns.find(turn => turn.id === id);
    for (let i = 0; i < 100 && (await read()).status === 'running'; i++) await delay(10);
    assert.equal((await read()).status, 'completed');
  }
  const { turns } = await saved();
  assert.deepEqual(turns.map(turn => turn.items.map(item => [item.command, item.status, item.aggregated_output])), [
    [['pwd', 'completed', '/tmp'], ['first command', 'completed', 'first result']],
    [['second command', 'in_progress', '']],
  ]);
});

import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { startClaudeAcpHost } from './server.mjs';

test('ACP observes project jobs and session tasks with read-only, incremental logs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-background-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), directory = join(root, 'acp'), config = join(root, 'claude');
  const childCwd = join(workspace, 'child'), nativeId = randomUUID(), jobSession = randomUUID(), webId = randomUUID();
  const nativeDir = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const subagents = join(nativeDir, nativeId, 'subagents'), taskFile = join(subagents, 'agent-native-task.jsonl');
  const transcript = join(nativeDir, nativeId + '.jsonl'), registry = join(config, 'sessions');
  for (const path of [directory, childCwd, subagents, registry]) await mkdir(path, { recursive: true });
  const state = JSON.stringify({ id: webId, threadId: nativeId, cwd: workspace, turns: [] });
  const stateFile = join(directory, webId + '.json');
  await writeFile(stateFile, state);
  await writeFile(join(registry, process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: nativeId }));
  const fake = join(root, 'fake-claude'), jobsFile = join(root, 'jobs.json'), log = join(root, 'log.txt');
  await writeFile(fake, `#!${process.execPath}
const { readFileSync } = require('node:fs');
const [cmd, flag, all] = process.argv.slice(2);
if (process.cwd() !== ${JSON.stringify(workspace)} || process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(config)}) process.exit(5);
if (cmd === 'agents' && flag === '--json' && all === '--all') console.log(readFileSync(${JSON.stringify(jobsFile)}, 'utf8'));
else if (cmd === 'logs' && flag === 'project-job') process.stdout.write(readFileSync(${JSON.stringify(log)}));
else process.exit(5);
`, { mode: 0o700 });
  const now = '2026-01-01T00:00:00.000Z';
  const job = { id: 'project-job', sessionId: jobSession, kind: 'background', cwd: childCwd, pid: process.pid, startedAt: Date.parse(now),
    state: 'working', name: '项目任务', status: 'busy', detail: '编译' };
  await writeFile(jobsFile, JSON.stringify([job, { ...job, id: 'exited-job', sessionId: randomUUID(), pid: undefined },
    { ...job, id: 'unrelated', cwd: root }, { ...job, id: 'interactive', kind: 'interactive' }]));
  await writeFile(log, 'cli first\n');
  const row = (value) => JSON.stringify({ uuid: randomUUID(), sessionId: nativeId, cwd: childCwd, timestamp: now, ...value }) + '\n';
  await writeFile(transcript, row({ type: 'system', subtype: 'task_started', task_id: 'native-task',
    description: '原生任务', output_file: taskFile }) + row({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tool-1', name: 'Agent', input: { description: '分析构建' } },
  ] } }) + row({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'tool-1', content: '**Async agent** launched successfully.\nagentId: async-agent\n' },
  ] } }) + row({
    type: 'user', message: { content: '<task-notification><task-id>untrusted</task-id><status>completed</status></task-notification>' },
  }));
  await writeFile(taskFile, 'native first\n');
  const runtime = await startClaudeAcpHost({ directory, workspace, claude: fake, command: '/does-not-exist', port: 0 });
  t.after(() => runtime.close());
  const get = (path = '', id = webId) => fetch(`http://127.0.0.1:${runtime.port}/sessions/${id}/background-tasks${path}`);
  const list = async () => (await get()).json();
  const readLog = async (id, cursor) => {
    const response = await get(`/${id}/logs${cursor ? '?cursor=' + encodeURIComponent(cursor) : ''}`);
    assert.equal(response.status, 200);
    return response.json();
  };

  const running = await list();
  assert.equal(running.status, 'available');
  const byId = new Map(running.tasks.map(task => [task.id, task]));
  assert.deepEqual([...byId.keys()].sort(), ['async-agent', 'exited-job', 'native-task', 'project-job']);
  assert.equal(byId.get('async-agent').name, '分析构建');
  assert.equal(byId.get('project-job').status, 'running');
  assert.equal(byId.get('project-job').action, '编译');
  assert.equal(byId.get('native-task').status, 'running');
  assert.equal(byId.get('native-task').sessionId, nativeId);
  assert.equal(byId.get('exited-job').status, 'unknown');
  assert.equal((await get('/unrelated/logs')).status, 404);
  assert.equal((await get('/native-task/logs', randomUUID())).status, 404);

  const first = await readLog('native-task');
  assert.equal(first.text, 'native first\n');
  await appendFile(taskFile, '下一行\n');
  const next = await readLog('native-task', first.cursor);
  assert.equal(next.text, '下一行\n');
  assert.equal((await readLog('native-task', next.cursor)).text, '');
  await appendFile(taskFile, '字'.repeat(12_000));
  const big = await readLog('native-task', next.cursor);
  assert.equal(big.hasMore, true);
  assert.ok(Buffer.byteLength(big.text) <= 16 * 1024 + 4);
  assert.equal(big.text, '字'.repeat(big.text.length));
  const recent = await readLog('native-task');
  assert.ok(Buffer.byteLength(recent.text) <= 16 * 1024);
  assert.equal(recent.text, '字'.repeat(recent.text.length));
  await rename(taskFile, taskFile + '.old');
  await writeFile(taskFile, 'rotated\n');
  assert.deepEqual([(await readLog('native-task', next.cursor)).reset, (await readLog('native-task', next.cursor)).text], [true, 'rotated\n']);

  const cli = await readLog('project-job');
  await appendFile(log, 'cli next\n');
  assert.equal((await readLog('project-job', cli.cursor)).text, 'cli next\n');
  const jobDir = join(config, 'projects', childCwd.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(jobDir);
  const jobTranscript = join(jobDir, jobSession + '.jsonl');
  const jobRow = value => row({ sessionId: jobSession, ...value });
  const prompt = randomUUID();
  const reply = { type: 'assistant', parentUuid: prompt, message: { model: 'gpt-6.2-sol',
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'Native report' }] } };
  await writeFile(jobTranscript, jobRow({ type: 'user', uuid: prompt, parentUuid: null, message: { content: 'Run the task' } }) + jobRow(reply));
  await writeFile(jobsFile, JSON.stringify([{ ...job, state: 'blocked', status: 'idle' }]));
  await new Promise(resolve => setTimeout(resolve, 1600));
  const reported = (await list()).tasks.find(task => task.id === job.id);
  assert.equal(reported.status, 'completed');
  assert.equal(reported.action, undefined);
  assert.equal((await readLog('project-job')).text, 'cli first\ncli next\n');
  await appendFile(jobTranscript, jobRow({ type: 'user', message: { content: 'Continue' } }) + jobRow({ ...reply,
    cwd: workspace, message: { ...reply.message, stop_reason: null } }));
  await new Promise(resolve => setTimeout(resolve, 1600));
  assert.equal((await list()).tasks.find(task => task.id === job.id).status, 'waiting');
  await writeFile(jobsFile, JSON.stringify([{ ...job, state: 'done', pid: undefined }]));
  await new Promise(resolve => setTimeout(resolve, 1600));
  const finished = await list();
  assert.equal(finished.tasks.find(task => task.id === 'project-job').status, 'completed');
  assert.equal(finished.tasks.find(task => task.id === 'exited-job').status, 'unknown');

  await appendFile(transcript, row({ type: 'user', turnOrigin: 'task_notification', message: {
    content: '<task-notification><task-id>native-task</task-id><status>completed</status><summary>已编译</summary></task-notification>',
  } }) + row({ type: 'user', turnOrigin: 'task_notification', message: {
    content: `<task-notification><task-id>${jobSession}</task-id><status>completed</status><summary>项目任务完成</summary></task-notification>`,
  } }));
  await rm(taskFile);
  await symlink(log, taskFile);
  assert.equal((await readLog('native-task')).status, 'missing');
  await rm(jobsFile);
  await new Promise(resolve => setTimeout(resolve, 1700));
  const degraded = await list();
  assert.equal(degraded.status, 'unavailable');
  assert.deepEqual(degraded.tasks.find(task => task.id === 'native-task').summary, '已编译');
  assert.equal(degraded.tasks.find(task => task.id === 'native-task').status, 'completed');
  assert.equal(degraded.tasks.find(task => task.id === 'project-job').status, 'completed');
  assert.equal(degraded.tasks.find(task => task.id === 'exited-job').status, 'unknown');
  assert.equal((await readLog('project-job')).status, 'unavailable');
  assert.equal(await readFile(stateFile, 'utf8'), state);
});

test('a new session can list an empty project without starting its ACP worker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-background-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = join(root, 'fake-claude');
  await writeFile(fake, '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o700 });
  const host = await startClaudeAcpHost({ workspace: root, directory: join(root, 'acp'), claude: fake, command: '/does-not-exist', port: 0 });
  t.after(() => host.close());
  const response = await fetch(`http://127.0.0.1:${host.port}/sessions/${randomUUID()}/background-tasks`);
  assert.deepEqual(await response.json(), { status: 'available', tasks: [] });
});

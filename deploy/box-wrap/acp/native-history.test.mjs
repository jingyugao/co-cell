import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { appendFile, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startClaudeAcpHost } from './server.mjs';
import { unmappedClaudeNotifications } from './native-history.mjs';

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

test('local Claude direct import merges notifications read-only and hands off a single native parent chain', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-native-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const nativeId = randomUUID(), wrongId = randomUUID(), webId = randomUUID(), otherId = randomUUID();
  const transcript = join(project, nativeId + '.jsonl'), adapter = join(root, 'adapter.mjs');
  const calls = join(root, 'adapter-calls'), registry = join(config, 'sessions');
  const token = 'x'.repeat(40), previousConfig = process.env.CLAUDE_CONFIG_DIR;
  let host;
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true }); await mkdir(registry);
    const rows = [
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'old question' } },
      { type: 'assistant', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }, { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'pwd' } }] } },
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: '/workspace' }] } },
    ];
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
    await writeFile(join(project, wrongId + '.jsonl'), JSON.stringify({ ...rows[0], cwd: root, sessionId: wrongId }) + '\n');
    const before = createHash('sha256').update(await readFile(transcript)).digest('hex');
    await writeFile(adapter, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const cwd = ${JSON.stringify(workspace)};
const sessionId = ${JSON.stringify(nativeId)};
const transcript = ${JSON.stringify(transcript)};
let parentUuid;
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  appendFileSync(${JSON.stringify(calls)}, m.method + '\\n');
  let result = {};
  if (m.method === 'session/list') result = { sessions: [
    { sessionId, cwd, title: 'Native', updatedAt: '2026-01-01T00:00:00Z' },
    { sessionId: ${JSON.stringify(wrongId)}, cwd },
  ] };
  if (m.method === 'session/load') parentUuid = readFileSync(transcript, 'utf8').trim().split('\\n').map(JSON.parse).at(-1).uuid;
  if (m.method === 'session/prompt') {
    const uuid = randomUUID();
    appendFileSync(transcript, JSON.stringify({ cwd, sessionId, uuid, parentUuid, type: 'user',
      timestamp: new Date().toISOString(), message: { content: m.params.prompt[0].text } }) + '\\n');
    parentUuid = uuid;
    result = { stopReason: 'end_turn' };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`, { mode: 0o755 });
    process.env.CLAUDE_CONFIG_DIR = config;
    const start = () => startClaudeAcpHost({ directory: state, workspace, command: adapter, localToken: token, port: 0 });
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
    for (let i = 0; i < 100 && (await read()).turns.at(-1).status === 'running'; i++) await delay(15);
    const web = await read();
    assert.equal(web.turns.at(-1).status, 'completed');
    assert.equal(web.claudeWriter.owner, 'cocell');
    const webHead = JSON.parse((await readFile(transcript, 'utf8')).trim().split('\n').at(-1));
    assert.equal(webHead.parentUuid, later.at(-1).uuid);
    const writer = mode => request(`/sessions/${webId}/writer`, { mode });
    const pidFile = join(registry, process.pid + '.json');
    const stat = await readFile('/proc/self/stat', 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const registerTerminal = () => writeFile(pidFile, JSON.stringify({ pid: process.pid, sessionId: nativeId, procStart }));
    await registerTerminal();
    assert.equal((await read()).claudeWriter.owner, 'conflict');
    const conflict = await writer('terminal');
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'SESSION_ACTIVE');
    await unlink(pidFile);
    const release = await writer('terminal');
    assert.equal(release.status, 200);
    assert.deepEqual((await release.json()).claudeWriter, { mode: 'terminal', owner: 'idle', headUuid: webHead.uuid });
    await host.close(); host = await start();
    assert.equal((await read()).claudeWriter.mode, 'terminal');
    await registerTerminal();
    assert.equal((await read()).claudeWriter.owner, 'terminal');
    const blocked = await request(`/sessions/${webId}/turns`, { ...prompt, id: randomUUID() });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'SESSION_ACTIVE');
    assert.equal((await writer('cocell')).status, 409);
    const cli = { ...webHead, uuid: randomUUID(), parentUuid: webHead.uuid, message: { content: 'cli continuation' } };
    await appendFile(transcript, encode([cli]));
    await unlink(pidFile);
    assert.equal((await writer('cocell')).status, 200);
    const next = await request(`/sessions/${webId}/turns`, { ...prompt, id: randomUUID(), prompt: 'resumed on web' });
    assert.equal(next.status, 200);
    for (let i = 0; i < 100 && (await read()).turns.at(-1).status === 'running'; i++) await delay(15);
    assert.equal((await read()).turns.at(-1).status, 'completed');
    assert.equal(JSON.parse((await readFile(transcript, 'utf8')).trim().split('\n').at(-1)).parentUuid, cli.uuid);
    assert.equal((await writer('terminal')).status, 200);
    await appendFile(transcript, encode([{ ...cli, uuid: randomUUID(), parentUuid: rows[0].uuid }]));
    const diverged = await writer('cocell');
    assert.equal(diverged.status, 409);
    assert.equal((await diverged.json()).code, 'BRANCH_DIVERGED');
    assert.equal((await read()).claudeWriter.mode, 'terminal');
  } finally {
    await host?.close();
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    await rm(root, { recursive: true, force: true });
  }
});

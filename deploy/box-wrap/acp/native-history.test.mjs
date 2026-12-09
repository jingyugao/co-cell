import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startClaudeAcpHost } from './server.mjs';

test('local Claude discovery and direct import preserve native transcript and binding across restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cocell-claude-native-'));
  const workspace = join(root, 'workspace'), config = join(root, 'config'), state = join(root, 'state');
  const project = join(config, 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'));
  const nativeId = randomUUID(), wrongId = randomUUID(), webId = randomUUID(), otherId = randomUUID();
  const transcript = join(project, nativeId + '.jsonl'), adapter = join(root, 'adapter.mjs');
  const token = 'x'.repeat(40), previousConfig = process.env.CLAUDE_CONFIG_DIR;
  let host;
  try {
    await mkdir(workspace); await mkdir(project, { recursive: true });
    const rows = [
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'old question' } },
      { type: 'assistant', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }, { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'pwd' } }] } },
      { type: 'user', uuid: randomUUID(), cwd: workspace, sessionId: nativeId, timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: '/workspace' }] } },
    ];
    await writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    await writeFile(join(project, wrongId + '.jsonl'), JSON.stringify({ ...rows[0], cwd: root, sessionId: wrongId }) + '\n');
    const before = createHash('sha256').update(await readFile(transcript)).digest('hex');
    await writeFile(adapter, `#!${process.execPath}\nimport {createInterface} from 'node:readline';\ncreateInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);const result=m.method==='session/list'?{sessions:[{sessionId:${JSON.stringify(nativeId)},cwd:${JSON.stringify(workspace)},title:'Native',updatedAt:'2026-01-01T00:00:00Z'},{sessionId:${JSON.stringify(wrongId)},cwd:${JSON.stringify(workspace)}}]}:{};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')});\n`, { mode: 0o755 });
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
    const snapshot = await (await fetch(`http://127.0.0.1:${host.port}/sessions/${webId}`, { headers: { authorization: 'Bearer ' + token } })).json();
    assert.equal(snapshot.threadId, nativeId);
    assert.equal(snapshot.turns[0].prompt, 'old question');
    assert.equal(snapshot.turns[0].items[0].text, 'old answer');
    assert.equal(snapshot.turns[0].items[1].aggregated_output, '/workspace');
    await host.close(); host = await start();
    assert.equal((await request(`/sessions/${webId}/import`, { sourceNativeId: nativeId })).status, 200);
    assert.equal(createHash('sha256').update(await readFile(transcript)).digest('hex'), before);
  } finally {
    await host?.close();
    if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfig;
    await rm(root, { recursive: true, force: true });
  }
});

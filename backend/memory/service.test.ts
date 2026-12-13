import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ConversationMaterials } from '../../protocol/conversation-materials-types.js';
import type { Project, Session } from '../../protocol/types.js';
import { ConversationMaterialsService } from '../conversation-materials/service.js';
import { RegisteredHostExecution } from '../host-runtimes/execution.js';
import type { HostGateway } from '../host-runtimes/gateway.js';
import type { WebStateStore } from '../infra/storage/web-state.js';
import { SessionManager } from '../sessions/manager.js';
import type { StoredMemory } from './repository.js';
import { MemoryService } from './service.js';

const old = '2020-01-01T00:00:00.000Z';
const project: Project = { id: randomUUID(), runtimeId: randomUUID(), workspaceId: 'a'.repeat(64), name: 'host',
  requirementUrl: null, executionMode: 'local', workingDirectory: '/work', createdAt: old, updatedAt: old };
function session(): Session {
  return { id: randomUUID(), projectId: project.id, threadId: randomUUID(), title: 'chat', status: 'idle',
    archivedAt: null, startedAt: old, createdAt: old, updatedAt: old, turns: [], settings: { executionMode: 'local', modelEntryId: 'host-connector',
      workingDirectory: '/work', model: 'test', modelReasoningEffort: 'medium', sandboxMode: 'workspace-write',
      webSearchMode: 'disabled', networkAccessEnabled: false } };
}

async function fixture(t: TestContext, sessions: Session[], gateway?: Partial<HostGateway>, source = project,
  client?: ConstructorParameters<typeof MemoryService>[0]['client']) {
  const directory = await mkdtemp(join(process.cwd(), '.memory-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const records = new Map<string, StoredMemory>();
  const artifacts = new Map<string, ConversationMaterials>();
  const logs: Record<string, unknown>[] = [];
  const state = { close: async () => {}, listSessions: async () => sessions, listProjects: async () => [source],
    getSession: async (id: string) => sessions.find(s => s.id === id), getProject: async () => source };
  const manager = new SessionManager(directory, sessions[0].settings, state as unknown as WebStateStore);
  t.after(() => manager.close());
  if (gateway) manager.setRegisteredHostExecution(new RegisteredHostExecution(gateway as HostGateway));
  const materials = new ConversationMaterialsService({ directory, repository: {
    find: async key => [...artifacts.values()].find(a => a.sourceKey === key), get: async id => artifacts.get(id),
    findForSession: async () => [], insert: async a => { artifacts.set(a.id, a); return a; },
  } });
  const memory = new MemoryService({ directory, materials, state, client, logger: { write: event => logs.push(event) },
    hostHistory: (s, signal) => manager.readHostMaterialTurns(s, signal),
    repository: { list: async () => ({ items: [], hasMore: false }), get: async id => records.get(id),
      pending: async () => [...records.values()].filter(r => r.status === 'queued'),
      enqueue: async input => { records.set(input.sessionId, { ...input, id: input.sessionId, status: 'queued',
        firstMessage: '', files: [], fileCount: 0, encryptedCount: 0, createdAt: old, updatedAt: old }); },
      save: async record => { records.set(record.id, record); } } });
  return { directory, records, artifacts, memory, materials, logs };
}

test('Host memory skips denied history and publishes chronological Codex pages with source offsets without Cellbox', async t => {
  const denied = session(), chat = session();
  const calls: (string | undefined)[] = [];
  const { memory, records, artifacts, logs, directory } = await fixture(t, [denied, chat], {
    async dispatch(id, op) {
      assert.equal(id, project.id);
      assert.equal(op.action, 'history');
      if (op.sessionId === denied.id) throw new Error('denied');
      calls.push(op.cursor);
      const prompt = op.cursor ? 'first' : 'second';
      return { nativeId: chat.threadId, nextCursor: op.cursor ? null : 'older', updatedAt: old,
        turns: [{ id: prompt, status: 'completed', startedAt: Date.parse(old) / 1000, items: [
          { type: 'userMessage', content: [{ type: 'text', text: prompt }] },
          { type: 'agentMessage', id: randomUUID(), text: 'reply password=hidden123' }] }] };
    },
  });
  await memory.runOnce();
  assert.equal(records.get(denied.id)?.status, 'skipped');
  assert.ok(logs.some(e => e.event === 'memory.source_unavailable' && e.recordId === denied.id));
  assert.deepEqual(calls, [undefined, 'older']);
  const { record, files } = await memory.detail(chat.id);
  assert.equal(record.status, 'ready');
  assert.equal(record.hostRuntimeId, project.runtimeId);
  assert.equal(record.firstMessage, 'first');
  assert.equal(files[0].path, 'main/001.md');
  const { content } = await memory.content(chat.id, files[0].id, 0);
  assert.ok(content.includes(project.runtimeId!) && content.includes(chat.threadId!));
  assert.match(content, /first[\s\S]*reply[\s\S]*second/);
  assert.doesNotMatch(content, /hidden123/);
  assert.equal(artifacts.size, 1);
  const index = await readFile(join(directory, files[0].materialId!, 'events.jsonl'), 'utf8');
  assert.deepEqual(index.trim().split('\n').map(line => JSON.parse(line).source),
    [0, 1, 2, 3].map(offset => ({ runtimeId: project.runtimeId, threadId: chat.threadId, offset })));
});

test('Host Claude uses native identity and refuses changed bindings and active histories', async t => {
  const chats = [session(), session(), session(), session()].map(s => ({ ...s, agentKind: 'claude-code' as const }));
  const { memory, records } = await fixture(t, chats, { async dispatch(_, op) {
    assert.equal(op.action, 'history');
    const index = chats.findIndex(s => s.id === op.sessionId);
    if (index === 3) return { nativeId: chats[index].threadId, turns: [{ id: 'empty', startedAt: old, prompt: '', items: [] }] };
    if (op.cursor?.endsWith('before:turn')) return { nativeId: chats[index].threadId, updatedAt: old,
      turns: [{ id: 'earlier', status: 'completed', startedAt: old, prompt: 'earlier', items: [] }] };
    return { nextCursor: 'before:turn', historyRevision: 'a'.repeat(64), updatedAt: old, nativeId: index === 0 ? randomUUID() : chats[index].threadId,
      turns: [{ id: 'turn', status: index === 1 ? 'running' : 'completed', startedAt: old, prompt: 'Claude', items: [] }] };
  } });
  await memory.runOnce();
  assert.deepEqual([...records.values()].map(r => r.status), ['skipped', 'skipped', 'ready', 'skipped']);
  assert.equal(records.get(chats[2].id)?.firstMessage, 'earlier');
  assert.equal(records.get(chats[2].id)?.files[0].threadId, chats[2].threadId);
});

test('Sandbox still requires suspension and reuses the Box material cache', async t => {
  const chat = session();
  chat.settings.executionMode = 'sandbox';
  const box = { ...project, executionMode: 'sandbox' as const, workspaceId: undefined, runtimeId: undefined,
    sandbox: { id: 'box' } as Project['sandbox'] };
  for (const phase of ['running', 'suspended']) {
    const { memory, materials, records } = await fixture(t, [chat], undefined, box, {
      getBox: async () => ({ phase }),
    } as unknown as ConstructorParameters<typeof MemoryService>[0]['client']);
    const cached = await materials.live({ sessionId: chat.id, threadId: chat.threadId!, sourceUpdatedAt: old, boxId: 'box' },
      [{ id: chat.threadId!, name: 'main', path: 'main', turns: [{ items: [{ type: 'userMessage', text: 'box' }] }] }], true);
    await memory.runOnce();
    if (phase === 'running') assert.equal(records.size, 0);
    else assert.equal(records.get(chat.id)?.artifactId, cached.id);
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../../../protocol/types.js';
import { terminalResumeCommand } from './CopyTerminalResumeCommand.js';

const project = { id: 'wsl-project', hostExecution: 'connector' } as const;
const session: Pick<Session, 'projectId' | 'agentKind' | 'threadId' | 'settings' | 'claudeTerminal'> = {
  projectId: project.id, agentKind: 'claude-code', threadId: 'b700757a-276e-4947-b4b0-0a514a84eb45',
  settings: { executionMode: 'local', workingDirectory: '/src/co-cell', model: 'WSL 默认', modelReasoningEffort: 'medium',
    sandboxMode: 'workspace-write', webSearchMode: 'disabled', networkAccessEnabled: false },
};

test('builds a shell command from existing WSL session fields even when the terminal is occupied', () => {
  const occupied: typeof session = { ...session, claudeTerminal: { status: 'occupied', terminateExternal: 'a'.repeat(64) } };
  for (const current of [session, occupied]) {
    assert.equal(terminalResumeCommand(project, current),
      "cd '/src/co-cell' && claude --resume b700757a-276e-4947-b4b0-0a514a84eb45");
  }
  const settings = { ...session.settings, workingDirectory: "/src/A B/it's $(literal);`name`" };
  assert.equal(terminalResumeCommand(project, { ...session, settings }),
    "cd '/src/A B/it'\\''s $(literal);`name`' && claude --resume b700757a-276e-4947-b4b0-0a514a84eb45");
});

test('only bound Claude sessions in their registered WSL project can be resumed in a terminal', () => {
  assert.equal(terminalResumeCommand(null, session), undefined);
  assert.equal(terminalResumeCommand({ id: project.id }, session), undefined);
  assert.equal(terminalResumeCommand({ id: project.id, hostExecution: 'unavailable' }, session), undefined);
  assert.equal(terminalResumeCommand({ ...project, id: 'different-project' }, session), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, settings: { ...session.settings, executionMode: 'sandbox' } }), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, agentKind: 'codex' }), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, agentKind: undefined }), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, threadId: null }), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, threadId: 'not-a-uuid' }), undefined);
  assert.equal(terminalResumeCommand(project, { ...session, settings: { ...session.settings, workingDirectory: '' } }), undefined);
});

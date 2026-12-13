import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reduceAcpUpdate, mergeClaudeHistory } from './reducer.mjs';

const initial = { id: 'turn', status: 'running', items: [] };
const chunk = (text, messageId, sender = 'agent_message_chunk') =>
  ({ sessionUpdate: sender, messageId, content: { type: 'text', text } });
const call = { sessionUpdate: 'tool_call', toolCallId: 'T', name: 'Bash', rawInput: { command: 'pwd' }, status: 'pending' };
const result = { sessionUpdate: 'tool_call_update', toolCallId: 'T', rawOutput: '/tmp', status: 'completed' };
const run = (...updates) => updates.reduce(reduceAcpUpdate, initial);

for (const id of [undefined, 'm']) {
  test(`message ${id} preserves block order across tools, thoughts and user input`, () => {
    const events = [chunk('甲', id), call, chunk('乙', id), result, chunk('乙', id),
      chunk('想', id, 'agent_thought_chunk'), chunk('问', id, 'user_message_chunk'), chunk('丙', id)];
    const { items } = run(...events);
    assert.deepEqual(items.map(i => i.text ?? i.command), ['甲', 'pwd', '乙乙', '想', '问', '丙']);
    assert.equal(items[4].type, 'user_message');
    assert.equal(new Set(items.map(i => i.id)).size, items.length);
    assert.deepEqual(run(...events).items, items);
    assert.deepEqual(initial.items, []);
  });
}
for (const sender of ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk']) {
  test(sender + ' preserves all delta splits and routes interleaved messages', () => {
    for (let split = 1; split < 5; split++) {
      const text = 'aaabb';
      assert.deepEqual(run(chunk(text.slice(0, split), 'A', sender), chunk('b', 'B', sender),
        chunk(text.slice(split), 'A', sender)).items.map(i => i.text), [text, 'b']);
    }
  });
}
test('tool patches keep the first slot and terminal result even before declaration', () => {
  for (const pair of [[call, result], [result, call]]) {
    const turn = run(pair[0], chunk('answer'), pair[1], call, result, { ...result, status: 'in_progress', rawOutput: undefined });
    assert.deepEqual(turn.items[0], { id: 'T', type: 'command_execution', command: 'pwd', aggregated_output: '/tmp', status: 'completed' });
    assert.equal(turn.items.length, 2);
  }
  const closed = { ...run(call), status: 'completed' };
  assert.equal(reduceAcpUpdate(closed, result).items[0].status, 'completed');
  assert.equal(reduceAcpUpdate(closed, chunk('late')), closed);
  const tool = run({ ...call, name: 'Read' }, { ...result, status: 'failed', rawOutput: undefined,
    content: [{ type: 'content', content: { type: 'text', text: 'denied' } }] }).items[0];
  assert.equal(tool.result.content[0].text, 'denied');
  assert.equal(tool.status, 'failed');
});
test('plan is replaced, metadata and unnegotiated capabilities never split a block', () => {
  const plan = status => ({ sessionUpdate: 'plan', entries: [{ content: 'read', status }] });
  const metadata = ['available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update',
    'usage_update', 'notice', 'compaction_update', 'compaction_summary_chunk', 'future'].map(sessionUpdate => ({ sessionUpdate }));
  const { items } = run(plan('pending'), chunk('a'), ...metadata, plan('completed'), chunk('b'));
  assert.deepEqual(items[0].items, [{ text: 'read', completed: true }]);
  assert.equal(items[1].text, 'ab');
});
test('native order wins over clocks and steer absorption requires matching ID and input', () => {
  const turn = (id, day) => ({ id, prompt: id, startedAt: '2026-01-0' + day, items: [] });
  const web = { ...turn('web', 3), nativeTurnId: 'root', additionalUserInputs: ['other'], additionalUserInputPositions: [{ itemId: 'input' }] };
  const native = [turn('root', 2), turn('input', 1)];
  assert.deepEqual(mergeClaudeHistory([web], native).map(t => t.id), ['web', 'input']);
  assert.deepEqual(mergeClaudeHistory([{ ...web, additionalUserInputs: ['input'] }], native).map(t => t.id), ['web']);
});

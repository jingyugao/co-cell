import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, Turn } from '../../../protocol/types.js';
import { mergeSession } from './useSessionStream.js';
import { applySdkEvent } from '../../../util/session-events.js';

const now = '2026-09-24T00:00:00.000Z';
const turn = (id: string, startedAt: string): Turn => ({ id, prompt: id, images: [], status: 'completed',
  items: [{ id: `${id}-answer`, type: 'agent_message', text: id }], startedAt });
const base: Session = { id: 'session', threadId: 'thread', title: 'task', status: 'completed',
  settings: { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test', modelReasoningEffort: 'low',
    sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true },
  startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [] };

test('paged history remains visible after an SSE state update', () => {
  const older = turn('older', '2026-09-23T00:00:00.000Z');
  const latest = turn('latest', now);
  const loaded = { ...base, turns: [older, latest], historyNextCursor: 'next-old-page' };
  const state = { ...base, turns: [{ ...latest, items: [] }] };
  const merged = mergeSession(loaded, state);
  assert.deepEqual(merged.turns.map(item => item.id), ['older', 'latest']);
  assert.deepEqual(merged.turns[1].items, latest.items);
  assert.equal(merged.historyNextCursor, 'next-old-page');
});

test('native acceptance replaces the pending frame and keeps subsequent stream events on one turn', () => {
  const pending = { ...turn('web-turn', now), status: 'running' as const, items: [], codexAccepted: false };
  const accepted = { ...pending, nativeTurnId: 'native-turn', codexAccepted: true };
  const merged = mergeSession({ ...base, turns: [pending] }, { ...base, turns: [accepted] });
  assert.equal(merged.turns.length, 1);
  const streamed = applySdkEvent(merged, pending.id, { type: 'item.completed', item: turn('answer', now).items[0] });
  const history = { ...accepted, id: 'native-turn', status: 'completed' as const, items: streamed.turns[0].items };
  const completed = mergeSession(streamed, { ...base, turns: [history] });
  assert.equal(completed.turns.length, 1);
  assert.deepEqual(completed.turns[0].items, history.items);
});

test('a stale pending snapshot matches the accepted turn by its CoCell ID', () => {
  const pending = { ...turn('web-turn', now), status: 'running' as const, items: [] };
  const accepted = { ...pending, nativeTurnId: 'native-turn', codexAccepted: true, items: turn('answer', now).items };
  const merged = mergeSession({ ...base, turns: [accepted] }, { ...base, turns: [pending] });
  assert.equal(merged.turns.length, 1);
  assert.equal(merged.turns[0].nativeTurnId, 'native-turn');
  assert.deepEqual(merged.turns[0].items, accepted.items);
});

test('an accepted failed turn is not labelled as a failed browser submission', () => {
  const running = { ...turn('native', now), status: 'running' as const, codexAccepted: true };
  const failed = { ...running, status: 'failed' as const };
  const merged = mergeSession({ ...base, turns: [running] }, { ...base, turns: [failed] });
  assert.equal(merged.turns[0].clientFailure, undefined);
});

test('repeated additional user inputs stay ordered when histories and live state merge', () => {
  const running = { ...turn('native', now), status: 'running' as const, additionalUserInputs: ['补充', '补充'] };
  const stale = { ...running, additionalUserInputs: ['补充'] };
  const kept = mergeSession({ ...base, turns: [running] }, { ...base, turns: [stale] });
  assert.deepEqual(kept.turns[0].additionalUserInputs, ['补充', '补充']);
  const newer = { ...running, additionalUserInputs: ['补充', '补充', '再次补充'] };
  const advanced = mergeSession({ ...base, turns: [running] }, { ...base, turns: [newer] });
  assert.deepEqual(advanced.turns[0].additionalUserInputs, ['补充', '补充', '再次补充']);
});


test('registered Claude keeps loaded older pages through SSE updates', () => {
  const local = { ...base, agentKind: 'claude-code' as const, settings: { ...base.settings, executionMode: 'local' as const } };
  const older = turn('older', '2026-09-23T00:00:00.000Z'), latest = turn('latest', now);
  const merged = mergeSession({ ...local, turns: [older, latest], historyNextCursor: 'before:older' },
    { ...local, turns: [{ ...latest, prompt: 'updated' }], historyNextCursor: 'before:latest' }, true);
  assert.deepEqual(merged.turns.map(item => item.id), ['older', 'latest']);
  assert.equal(merged.turns[1].prompt, 'updated');
  assert.equal(merged.historyNextCursor, 'before:older');
});

test('the first Host history page replaces an empty metadata cursor', () => {
  const local = { ...base, agentKind: 'claude-code' as const, settings: { ...base.settings, executionMode: 'local' as const } };
  const merged = mergeSession({ ...local, turns: [], historyNextCursor: null },
    { ...local, turns: [turn('latest', now)], historyNextCursor: 'before:latest' }, true);
  assert.equal(merged.historyNextCursor, 'before:latest');
});

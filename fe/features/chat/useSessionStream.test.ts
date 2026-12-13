import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session, SessionTurnPage, Turn } from '../../../protocol/types.js';
import { HostHistoryCoordinator, mergeOrder, mergeSession, reconcileHostHistory } from './useSessionStream.js';
import { applySdkEvent } from '../../../util/session-events.js';

const now = '2026-09-24T00:00:00.000Z';
const turn = (id: string, startedAt: string): Turn => ({ id, prompt: id, images: [], status: 'completed',
  items: [{ id: `${id}-answer`, type: 'agent_message', text: id }], startedAt });
const base: Session = { id: 'session', threadId: 'thread', title: 'task', status: 'completed',
  settings: { executionMode: 'sandbox', workingDirectory: '/workspace', model: 'test', modelReasoningEffort: 'low',
    sandboxMode: 'danger-full-access', webSearchMode: 'disabled', networkAccessEnabled: true },
  startedAt: now, createdAt: now, updatedAt: now, archivedAt: null, turns: [] };

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test('a completed Claude Turn accepts steer position corrections through paged refresh', async t => {
  const tool = { id: 'tool', type: 'command_execution' as const, command: 'pwd', aggregated_output: '', status: 'completed' as const };
  const failed = { ...tool, id: 'web-only', command: '', status: 'failed' as const };
  const thought = { id: 'thought', type: 'reasoning' as const, text: 'Thinking after steer' };
  const final = { id: 'final', type: 'agent_message' as const, text: 'Final' };
  const question = { id: 'positioned-question', questions: [{ title: 'Continue?' }], createdAt: now,
    status: 'answered' as const, answer: 'Yes', beforeItemIndex: 4 };
  const original: Turn = { ...turn('web', now), nativeTurnId: 'original', items: [tool, failed, thought, final],
    userInputRequests: [question],
    additionalUserInputs: ['send this', 'send this'], additionalUserInputPositions: [{ beforeItemIndex: 4 }, { beforeItemIndex: 4 }] };
  const split: Turn = { ...turn('steer-native', now), prompt: 'send this' };
  const latest = turn('next', '2026-09-25T00:00:00.000Z');
  const first: Session = { ...base, agentKind: 'claude-code', historyRevision: 'original',
    historyNextCursor: 'before:next', turns: [latest] };
  const corrected: Turn = { ...original, items: [tool, failed, thought, { ...thought, id: 'inserted' }, final],
    userInputRequests: [{ ...question, beforeItemIndex: 5 }],
    additionalUserInputPositions: [{ beforeItemIndex: 2, itemId: split.id }, { beforeItemIndex: 3, itemId: 'steer-other' }] };
  let displayed = first, refresh = false;
  const coordinator = new HostHistoryCoordinator(() => displayed, value => { displayed = value; }, async cursor => {
    assert.equal(cursor, 'before:next');
    return { turns: refresh ? [corrected] : [original, split], nextCursor: null };
  }, error => assert.fail(String(error)), 0);
  t.after(() => coordinator.close());
  coordinator.accept(first);
  assert.equal(await coordinator.loadOlder(), true);
  assert.deepEqual(displayed.turns.map(turn => turn.id), [original.id, split.id, latest.id]);
  refresh = true;
  coordinator.accept({ ...first, historyRevision: 'corrected' });
  await tick();
  assert.deepEqual(displayed.turns.map(turn => turn.id), [original.id, latest.id]);
  assert.deepEqual(displayed.turns[0].items, corrected.items);
  assert.deepEqual(displayed.turns[0].additionalUserInputs, corrected.additionalUserInputs);
  assert.deepEqual(displayed.turns[0].additionalUserInputPositions, corrected.additionalUserInputPositions);
  assert.deepEqual(displayed.turns[0].userInputRequests, corrected.userInputRequests);
  assert.equal(displayed.turns[0].status, 'completed');
  assert.equal(displayed.historyNextCursor, null);

  const stale = await reconcileHostHistory(displayed, { ...displayed, turns: [original, split, latest] },
    async () => { throw new Error('unexpected page'); });
  assert.deepEqual(stale.turns.map(turn => turn.id), [original.id, latest.id]);
  assert.deepEqual(stale.turns[0].items, corrected.items);
  assert.deepEqual(stale.turns[0].additionalUserInputPositions, corrected.additionalUserInputPositions);
  assert.deepEqual(stale.turns[0].userInputRequests, corrected.userInputRequests);
});
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test('manual older request cannot advance past a newer unresolved gap', async () => {
  const older = deferred<{ turns: Turn[]; nextCursor: string | null }>();
  const gap = deferred<{ turns: Turn[]; nextCursor: string | null }>();
  const previous = { ...base, turns: [turn('1', now), turn('20', now)], historyNextCursor: 'before:1' };
  let current = previous as Session;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    cursor => cursor === 'before:1' ? older.promise : gap.promise, () => {}, 0);
  coordinator.accept(previous);
  const manual = coordinator.loadOlder();
  coordinator.accept({ ...base, turns: [turn('22', now)], historyNextCursor: 'before:22' });
  gap.reject(new Error('offline'));
  await tick();
  older.resolve({ turns: [turn('0', now)], nextCursor: null });
  await manual;
  assert.equal(current.historyNextCursor, 'before:22');
  assert.ok(current.turns.some(value => value.id === '0'));
  coordinator.close();
});

const pendingQuestion = { id: 'question', questions: [{ title: 'Continue?' }], createdAt: now,
  blocking: true, status: 'pending' as const };

test('Claude notification reporting and report update on a later snapshot', async () => {
  const initial: Turn = { ...turn('notice', now), turnOrigin: 'task_notification', items: [],
    taskNotification: { reporting: 'incomplete' } };
  const current: Session = { ...base, agentKind: 'claude-code', turns: [initial] };
  const updated: Turn = { ...initial, taskNotification: { reporting: 'completed', report: 'Report' },
    items: [{ id: 'reply', type: 'agent_message', text: 'Finished' }] };
  const merged = await reconcileHostHistory(current, { ...current, turns: [updated] }, async () => { throw new Error('unexpected page'); });
  assert.equal(merged.turns[0].taskNotification?.reporting, 'completed');
  assert.equal(merged.turns[0].taskNotification?.report, 'Report');
  assert.deepEqual(merged.turns[0].items, updated.items);
  const stale = await reconcileHostHistory(merged, current, async () => { throw new Error('unexpected page'); });
  assert.equal(stale.turns[0].taskNotification?.reporting, 'completed');
  assert.equal(stale.turns[0].taskNotification?.report, 'Report');
  assert.deepEqual(stale.turns[0].items, updated.items);
});

test('a Claude revision refreshes loaded older turns even when the first page overlaps', async t => {
  const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
  const source = { ...turn('question-owner', now), userInputRequests: [{ ...pendingQuestion, blocking: false, status: 'queued' as const }] };
  const latest = turn('latest', '2026-09-25T00:00:00.000Z');
  const notification = { ...turn('notification', '2026-09-24T01:00:00.000Z'), turnOrigin: 'task_notification' as const };
  const first: Session & { historyRevision: string } = { ...local, historyRevision: 'old', turns: [latest], historyNextCursor: 'before:latest' };
  let current: Session = first;
  const stale = deferred<SessionTurnPage>();
  let phase: 'initial' | 'refreshing' | 'revised' = 'initial';
  let cancelled: AbortSignal | undefined;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async (cursor, signal) => {
    assert.equal(cursor, 'before:latest');
    if (phase === 'refreshing') { cancelled = signal; return stale.promise; }
    return { turns: phase === 'revised'
      ? [{ ...source, userInputRequests: [{ ...source.userInputRequests[0], status: 'answered', answer: 'yes' }] }, notification]
      : [source], nextCursor: null };
  }, error => assert.fail(String(error)), 0);
  t.after(() => coordinator.close());
  coordinator.accept(first);
  assert.equal(await coordinator.loadOlder(), true);
  phase = 'refreshing';
  coordinator.accept({ ...first, historyRevision: 'superseded' });
  assert.ok(cancelled);
  phase = 'revised';
  coordinator.accept({ ...first, historyRevision: 'new' });
  assert.ok(cancelled.aborted);
  stale.resolve({ turns: [source], nextCursor: null });
  await tick();
  assert.equal(current.turns.find(turn => turn.id === source.id)?.userInputRequests?.[0]?.status, 'answered');
  assert.ok(current.turns.some(turn => turn.id === notification.id));
  assert.equal(current.historyNextCursor, null);
});

test('a verified Claude native ID collapses both previously displayed copies of a web turn', () => {
  const web = { ...turn('web', now), status: 'running' as const };
  const native = turn('native', now);
  const current = { ...base, agentKind: 'claude-code' as const, turns: [native, web] };
  const merged = mergeSession(current, { ...current, turns: [{ ...web, status: 'completed', nativeTurnId: native.id }] }, true);
  assert.deepEqual(merged.turns.map(value => [value.id, value.nativeTurnId, value.status]), [[web.id, native.id, 'completed']]);
});

for (const displayedCopy of ['web', 'native'] as const) {
  test(`the first linked Claude history page keeps web control and content with a displayed ${displayedCopy} copy`, async t => {
    const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
    const thought = { id: 'agent_thought_chunk:message', type: 'reasoning' as const, text: 'Checking.' };
    const tool = { id: 'tool', type: 'command_execution' as const, status: 'in_progress' as const, command: 'pwd', aggregated_output: '' };
    const answered = { ...pendingQuestion, status: 'answered' as const, answer: 'yes' };
    const web: Turn = { ...turn('web', now), completedAt: now, items: [thought, tool], userInputRequests: [answered] };
    const native = { ...turn('native', now), prompt: web.prompt, items: [] };
    const linked: Turn = { ...web, nativeTurnId: native.id, status: displayedCopy === 'web' ? 'completed' : 'failed',
      items: [{ ...thought, text: 'Checking. Ready.' }, { ...tool, status: 'completed', aggregated_output: '/workspace' },
        { id: 'native-message-0', type: 'agent_message', text: 'Done.' }],
      userInputRequests: displayedCopy === 'web' ? [pendingQuestion] : [answered] };
    const latest = turn('latest', '2026-09-25T00:00:00.000Z');
    let current: Session = { ...local, turns: [displayedCopy === 'web' ? web : native, latest], historyNextCursor: 'before:latest' };
    let reads = 0;
    const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async () => ({
      turns: ++reads === 1 ? [linked] : [native, { ...web, status: 'running', userInputRequests: [pendingQuestion] }],
      nextCursor: reads === 1 ? 'before:web' : null,
    }), error => assert.fail(String(error)), 0);
    t.after(() => coordinator.close());
    coordinator.accept(current);
    const assertLinked = () => {
      assert.deepEqual(current.turns.map(value => value.id), ['web', 'latest']);
      assert.equal(current.turns[0].nativeTurnId, 'native');
      assert.equal(current.turns[0].status, linked.status);
      assert.equal(current.turns[0].completedAt, now);
      assert.deepEqual(current.turns[0].userInputRequests, [answered]);
      assert.deepEqual(current.turns[0].items, linked.items);
    };
    assert.equal(await coordinator.loadOlder(), true);
    assertLinked();
    assert.equal(await coordinator.loadOlder(), true);
    assertLinked();
  });
}

test('rolling Claude revisions refresh only the loaded range until manual pagination', async t => {
  const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
  const entries = Array.from({ length: 62 }, (_, i) => turn(String(i + 1), new Date(Date.UTC(2026, 0, 1, 0, i + 1)).toISOString()));
  const queued = { ...pendingQuestion, blocking: false, status: 'queued' as const };
  // The bottom cursor points to the native ID even after a page learns the web ID.
  const boundary = { ...entries[40], id: 'web-41', nativeTurnId: '41', userInputRequests: [queued] };
  entries[40] = boundary;
  const notice = (index: number, id: string): Turn => ({ ...turn(id, entries[index].startedAt), turnOrigin: 'task_notification' });
  const inside = notice(41, 'inside'), outside = notice(39, 'outside');
  const displaced: Turn = { ...turn('displaced', entries[37].startedAt), status: 'running' };
  let current: Session = { ...local, turns: [displaced, ...entries.slice(40, 60)], historyNextCursor: 'before:41',
    historyRevision: 'initial' };
  const stale = deferred<SessionTurnPage>();
  let staleSignal: AbortSignal | undefined;
  let bottomPresent = true;
  const errors: unknown[] = [];
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async (cursor, signal) => {
    if (cursor === 'before:41') return { turns: [...entries.slice(21, 40), outside], nextCursor: 'before:22' };
    if (cursor === 'before:42') return { turns: entries.slice(21, 41), nextCursor: 'before:22' };
    assert.equal(cursor, 'before:43');
    if (!staleSignal) { staleSignal = signal; return stale.promise; }
    if (!bottomPresent) return { turns: [outside, entries[41]], nextCursor: null };
    return { turns: [...entries.slice(22, 38), { ...displaced, status: 'completed' }, ...entries.slice(38, 40), outside, {
      ...boundary, userInputRequests: [{ ...queued, status: 'answered', answer: 'yes' }],
    }, entries[41], inside], nextCursor: 'before:23' };
  }, error => errors.push(error), 0);
  t.after(() => coordinator.close());
  coordinator.accept(current);
  const revision = (start: number, historyRevision: string) => ({ ...local,
    turns: [...(start === 41 ? [displaced] : []), ...entries.slice(start, start + 20)],
    historyNextCursor: `before:${start + 1}`, historyRevision });
  coordinator.accept(revision(41, 'rolled'));
  assert.equal(current.historyNextCursor, 'before:41');
  await tick();
  assert.deepEqual(current.turns.map(value => value.id), [displaced.id, ...entries.slice(40, 61).map(value => value.id)]);
  assert.equal(current.historyNextCursor, 'before:41');
  coordinator.accept(revision(42, 'superseded'));
  coordinator.accept(revision(42, 'latest'));
  assert.ok(staleSignal?.aborted);
  stale.resolve({ turns: [boundary], nextCursor: 'before:41' });
  await tick();
  assert.deepEqual(current.turns.map(value => value.id),
    [displaced.id, 'web-41', '42', inside.id, ...entries.slice(42).map(value => value.id)]);
  assert.equal(current.turns[0].status, 'completed');
  assert.equal(current.turns[1].userInputRequests?.[0].status, 'answered');
  assert.equal(current.historyNextCursor, 'before:41');
  assert.deepEqual(errors, []);
  bottomPresent = false;
  coordinator.accept(revision(42, 'missing-bottom'));
  await tick();
  assert.match(String(errors[0]), /历史分页位置已变化/);
  assert.equal(current.historyNextCursor, 'before:41');
  assert.equal(current.turns.some(value => value.id === outside.id), false);
  assert.equal(await coordinator.loadOlder(), true);
  assert.ok(current.turns.some(value => value.id === outside.id));
  assert.equal(current.turns[0].id, '22');
  assert.equal(current.historyNextCursor, 'before:22');
});

for (const firstResponse of ['manual', 'automatic'] as const) {
  test(`a Claude revision keeps the manually advanced bottom edge when the ${firstResponse} response arrives first`, async t => {
    const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
    const entries = Array.from({ length: 7 }, (_, i) => turn(String(i + 1), new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()));
    let current: Session = { ...local, turns: entries.slice(3, 6), historyNextCursor: 'before:4', historyRevision: 'initial' };
    const automatic = deferred<SessionTurnPage>(), manual = deferred<SessionTurnPage>();
    const calls: string[] = [];
    const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, (cursor, signal) => {
      calls.push(cursor);
      if (cursor === 'before:4') return manual.promise.then(page => { assert.equal(signal.aborted, false); return page; });
      assert.equal(cursor, 'before:5');
      return calls.length === 2 ? automatic.promise : Promise.resolve({ turns: entries.slice(0, 4), nextCursor: null });
    }, error => assert.fail(String(error)), 0);
    t.after(() => coordinator.close());
    coordinator.accept(current);
    const manualRead = coordinator.loadOlder();
    const rolled = { ...local, turns: entries.slice(4), historyNextCursor: 'before:5', historyRevision: 'rolled' };
    coordinator.accept(rolled);
    const finishManual = async () => {
      manual.resolve({ turns: entries.slice(1, 3), nextCursor: 'before:2' });
      assert.equal(await manualRead, true);
    };
    const finishAutomatic = async () => {
      automatic.resolve({ turns: entries.slice(0, 4), nextCursor: null });
      await tick();
    };
    if (firstResponse === 'manual') { await finishManual(); await finishAutomatic(); }
    else { await finishAutomatic(); await finishManual(); }
    assert.equal(current.historyNextCursor, 'before:2');
    assert.deepEqual(current.turns.map(value => value.id), entries.slice(1).map(value => value.id));
    coordinator.accept({ ...rolled, historyRevision: 'next' });
    await tick();
    assert.equal(current.historyNextCursor, 'before:2');
    assert.deepEqual(current.turns.map(value => value.id), entries.slice(1).map(value => value.id));
    assert.deepEqual(calls, ['before:4', 'before:5', 'before:5']);
  });
}

for (const firstResponse of ['manual', 'automatic'] as const) {
  test(`overlapping Claude pages keep the fuller turn and confirmed answers when the ${firstResponse} page publishes first`, async t => {
    const automatic = deferred<SessionTurnPage>();
    const manual = deferred<SessionTurnPage>();
    const nativeId = '00000000-0000-4000-8000-000000000001';
    const answer = { id: '00000000-0000-4000-8000-000000000002-0', type: 'agent_message' as const, text: 'Opening.' };
    const tool = { id: 'toolu_command', type: 'command_execution' as const, command: 'pwd',
      status: 'in_progress' as const, aggregated_output: '' };
    const pending = { ...pendingQuestion, id: 'async-pending', blocking: false };
    const queued = { ...pending, id: 'async-queued', status: 'queued' as const, deliveryStatus: 'sending' as const,
      answers: ['use staging'], answerTurnId: 'queued-reply' };
    const currentAnswer = { ...pendingQuestion, status: 'answered' as const, answer: 'yes', answers: ['yes'],
      answeredAt: now, deliveryStatus: 'accepted' as const };
    const pendingAnswer = { ...pending, status: 'answered' as const, answer: 'use the workspace', answers: ['use the workspace'],
      answeredAt: '2026-09-24T00:01:00.000Z', answerTurnId: 'pending-reply', deliveryStatus: 'accepted' as const };
    const queuedAnswer = { ...pending, id: queued.id, status: 'answered' as const, answer: 'use staging',
      answeredAt: '2026-09-24T00:02:00.000Z', deliveryStatus: 'accepted' as const };
    const oldTurn = { ...turn(nativeId, now), items: [answer, tool], userInputRequests: [pendingQuestion, pending, queued] };
    const shown = { ...oldTurn, completedAt: now, userInputRequests: [currentAnswer, pending, queued] };
    const answered = [currentAnswer, pendingAnswer, { ...queued, ...queuedAnswer }];
    const fuller: Turn = { ...oldTurn, items: [
      { ...answer, text: 'Opening. Workspace is ready.' },
      { ...tool, status: 'completed', aggregated_output: '/workspace' },
    ] };
    const older = turn('older', '2026-09-23T00:00:00.000Z');
    const oldest = turn('oldest', '2026-09-22T00:00:00.000Z');
    const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
    const nextCursor = `before:${nativeId}`;
    const requests: string[] = [];
    const errors: unknown[] = [];
    let current: Session = { ...local, turns: [shown], historyNextCursor: nextCursor };
    const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, cursor => {
      requests.push(cursor);
      if (requests.length === 1) return automatic.promise;
      if (requests.length === 2) return manual.promise;
      return Promise.resolve({ turns: [oldest, older], nextCursor: null });
    }, error => errors.push(error), 0);
    t.after(() => coordinator.close());
    coordinator.accept(current);
    coordinator.accept({ ...local, turns: [turn('latest', '2026-09-25T00:00:00.000Z')], historyNextCursor: 'before:latest' });
    assert.deepEqual(requests, ['before:latest']);
    const manualRead = coordinator.loadOlder();
    assert.deepEqual(requests, ['before:latest', 'before:latest']);

    const publishAutomatic = async () => {
      automatic.resolve({ turns: [older, { ...oldTurn, userInputRequests: [queuedAnswer, pendingQuestion, pendingAnswer] }],
        nextCursor: 'before:older' });
      await tick();
      assert.equal(current.turns.some(value => value.id === older.id), false);
      assert.deepEqual(current.turns.find(value => value.id === nativeId)?.userInputRequests, answered);
    };
    const publishManual = async () => {
      manual.resolve({ turns: [fuller], nextCursor });
      assert.equal(await manualRead, true);
      assert.deepEqual(current.turns.find(value => value.id === nativeId)?.items, fuller.items);
      assert.equal(current.historyNextCursor, nextCursor);
    };
    if (firstResponse === 'manual') {
      await publishManual();
      await publishAutomatic();
    } else {
      await publishAutomatic();
      await publishManual();
    }

    const result = current.turns.find(value => value.id === nativeId);
    assert.deepEqual(result?.items, fuller.items);
    assert.equal(result.status, 'completed');
    assert.equal(result.completedAt, now);
    assert.deepEqual(result.userInputRequests, answered);
    assert.equal(current.historyNextCursor, nextCursor);
    assert.equal(await coordinator.loadOlder(), true);
    assert.deepEqual(requests, ['before:latest', 'before:latest', nextCursor]);
    assert.deepEqual(current.turns.map(value => value.id), [oldest.id, older.id, nativeId, 'latest']);
    assert.equal(current.historyNextCursor, null);
    assert.deepEqual(errors, []);
  });
}

for (const status of ['completed', 'failed', 'cancelled'] as const) {
  test(`a manual page finishing after SSE catch-up preserves the ${status} native turn`, async () => {
    const older = deferred<{ turns: Turn[]; nextCursor: string | null }>();
    const catchUp = deferred<{ turns: Turn[]; nextCursor: string | null }>();
    const running = { ...turn('web-turn', now), nativeTurnId: 'native-turn', status: 'running' as const,
      userInputRequests: [pendingQuestion] };
    const finished: Turn = { ...running, id: 'native-turn', nativeTurnId: undefined, status,
      items: turn('final-answer', now).items,
      userInputRequests: status === 'completed' ? [{ ...pendingQuestion, status: 'answered', answer: 'yes' }] : [] };
    let current: Session = { ...base, turns: [running], historyNextCursor: 'before:web-turn' };
    const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, cursor => {
      if (cursor === 'before:web-turn') return older.promise;
      assert.equal(cursor, 'before:latest');
      return catchUp.promise;
    }, () => {}, 0);
    coordinator.accept(current);
    const manual = coordinator.loadOlder();
    coordinator.accept({ ...base, turns: [turn('latest', '2026-09-25T00:00:00.000Z')], historyNextCursor: 'before:latest' });
    catchUp.resolve({ turns: [finished], nextCursor: 'before:native-turn' });
    await tick();
    assert.equal(current.turns.find(value => value.id === finished.id)?.status, status);

    older.resolve({ turns: [turn('older', '2026-09-23T00:00:00.000Z'), running], nextCursor: null });
    assert.equal(await manual, true);
    const resolved = current.turns.find(value => (value.nativeTurnId ?? value.id) === finished.id);
    assert.equal(resolved?.status, status);
    assert.deepEqual(resolved.items, finished.items);
    assert.deepEqual(resolved.userInputRequests, finished.userInputRequests);
    assert.deepEqual(current.turns.map(value => value.id), ['older', 'native-turn', 'latest']);
    assert.equal(current.historyNextCursor, null);
    coordinator.close();
  });
}

test('a manual Claude page fills in an already completed native turn after catch-up fails', async () => {
  const nativeId = '00000000-0000-4000-8000-000000000001';
  const runningTool = { id: 'toolu_command', type: 'command_execution' as const,
    command: 'pwd', aggregated_output: '', status: 'in_progress' as const };
  const runningMcp = { id: 'toolu_read', type: 'mcp_tool_call' as const,
    server: 'claude', tool: 'Read', arguments: { path: 'example' }, status: 'in_progress' as const };
  const opening = { id: '00000000-0000-4000-8000-000000000002-0', type: 'agent_message' as const, text: 'Opening the workspace.' };
  const shown: Turn = { ...turn(nativeId, now), items: [opening, runningTool, runningMcp],
    userInputRequests: [{ ...pendingQuestion, status: 'answered', answer: 'yes' }], completedAt: now };
  const expanded: Turn = { ...shown, items: [
    { ...opening, text: `${opening.text} Checking files.` },
    { ...runningTool, status: 'completed', aggregated_output: '/workspace' },
    { ...runningMcp, status: 'failed', result: { content: [{ type: 'text', text: 'File not found' }] } },
    { id: '00000000-0000-4000-8000-000000000003-0', type: 'agent_message', text: 'The workspace is ready.' },
  ], userInputRequests: [pendingQuestion] };
  const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
  let current: Session = { ...local, turns: [shown], historyNextCursor: `before:${nativeId}` };
  let calls = 0;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async cursor => {
    if (cursor === 'before:latest') {
      if (++calls === 1) throw new Error('offline');
      return { turns: [expanded], nextCursor: `before:${nativeId}` };
    }
    assert.equal(cursor, `before:${nativeId}`);
    const stale: Turn = { ...shown, status: 'running', completedAt: undefined, userInputRequests: [pendingQuestion] };
    return { turns: [turn('older', '2026-09-23T00:00:00.000Z'), stale], nextCursor: null };
  }, () => {}, 0);
  coordinator.accept(current);
  coordinator.accept({ ...local, turns: [turn('latest', '2026-09-25T00:00:00.000Z')], historyNextCursor: 'before:latest' });
  await tick();
  assert.equal(current.historyNextCursor, 'before:latest');

  assert.equal(await coordinator.loadOlder(), true);
  assert.equal(current.historyNextCursor, `before:${nativeId}`);
  assert.deepEqual(current.turns[0].items, expanded.items);
  assert.deepEqual(current.turns[0].userInputRequests, shown.userInputRequests);
  assert.equal(await coordinator.loadOlder(), true);
  assert.equal(current.historyNextCursor, null);
  assert.deepEqual(current.turns.map(value => value.id), ['older', nativeId, 'latest']);
  assert.equal(current.turns[1].status, 'completed');
  assert.equal(current.turns[1].completedAt, shown.completedAt);
  assert.deepEqual(current.turns[1].userInputRequests, shown.userInputRequests);
  assert.deepEqual(current.turns[1].items, expanded.items);
  coordinator.close();
});

test('manual Claude history keeps displayed content when native identity or item continuity differs', async () => {
  const nativeId = '00000000-0000-4000-8000-000000000001';
  const shown = { ...turn('web-turn', now), nativeTurnId: nativeId };
  const unrelated = turn('unrelated', now).items[0];
  const local: Session = { ...base, agentKind: 'claude-code', settings: { ...base.settings, executionMode: 'local' } };
  let current: Session = { ...local, turns: [shown], historyNextCursor: 'before:latest' };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async cursor => {
    if (cursor === 'before:latest') return { turns: [{ ...shown, id: nativeId, nativeTurnId: undefined,
      items: [unrelated, ...turn('different', now).items] }], nextCursor: 'before:older' };
    return { turns: [{ ...shown, nativeTurnId: '00000000-0000-4000-8000-000000000002',
      items: [...shown.items, unrelated] }], nextCursor: null };
  }, () => {}, 0);
  coordinator.accept(current);
  assert.equal(await coordinator.loadOlder(), true);
  assert.equal(await coordinator.loadOlder(), true);
  assert.deepEqual(current.turns.map(value => [value.id, value.nativeTurnId, value.items]),
    [[shown.id, shown.nativeTurnId, shown.items]]);
  coordinator.close();
});

test('a late manual page does not reopen an answered question on a still-running turn', async () => {
  const older = deferred<{ turns: Turn[]; nextCursor: string | null }>();
  const running = { ...turn('running', now), status: 'running' as const, userInputRequests: [pendingQuestion] };
  const answered = { ...running, userInputRequests: [{ ...pendingQuestion, status: 'answered' as const, answer: 'yes' }] };
  let current: Session = { ...base, turns: [running], historyNextCursor: 'before:running' };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, () => older.promise, () => {}, 0);
  coordinator.accept(current);
  const manual = coordinator.loadOlder();
  coordinator.accept({ ...current, turns: [answered] });
  await tick();
  assert.deepEqual(current.turns[0].userInputRequests, answered.userInputRequests);

  older.resolve({ turns: [running], nextCursor: null });
  assert.equal(await manual, true);
  assert.deepEqual(current.turns[0].userInputRequests, answered.userInputRequests);
  coordinator.close();
});

test('a manual page can finish a running turn while preserving newer answers', async () => {
  const older = deferred<{ turns: Turn[]; nextCursor: string | null }>();
  const running = { ...turn('running', now), status: 'running' as const, userInputRequests: [pendingQuestion] };
  const answered = { ...running, userInputRequests: [{ ...pendingQuestion, status: 'answered' as const, answer: 'yes' }] };
  let current: Session = { ...base, turns: [running], historyNextCursor: 'before:running' };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, () => older.promise, () => {}, 0);
  coordinator.accept(current);
  const manual = coordinator.loadOlder();
  coordinator.accept({ ...current, turns: [answered] });
  await tick();

  older.resolve({ turns: [{ ...running, status: 'completed', userInputRequests: [pendingQuestion,
    { ...pendingQuestion, id: 'obsolete' }] }], nextCursor: null });
  assert.equal(await manual, true);
  assert.equal(current.turns[0].status, 'completed');
  assert.deepEqual(current.turns[0].userInputRequests, answered.userInputRequests);
  coordinator.close();
});

test('new snapshots abort obsolete slow catch-up and immediately publish latest control state', async () => {
  let current = { ...base, turns: [turn('1', now)], historyNextCursor: 'before:1' } as Session;
  const calls: { cursor: string; signal: AbortSignal; page: ReturnType<typeof deferred<{ turns: Turn[]; nextCursor: string | null }>> }[] = [];
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, (cursor, signal) => {
    const page = deferred<{ turns: Turn[]; nextCursor: string | null }>(); calls.push({ cursor, signal, page }); return page.promise;
  }, () => {}, 0);
  coordinator.accept(current);
  coordinator.accept({ ...base, title: 'old', turns: [turn('3', now)], historyNextCursor: 'before:3' });
  coordinator.accept({ ...base, title: 'latest', turns: [turn('4', now)], historyNextCursor: 'before:4' });
  assert.equal(current.title, 'latest');
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].cursor, 'before:4');
  calls[1].page.resolve({ turns: [turn('1', now), turn('2', now), turn('3', now)], nextCursor: null });
  await tick();
  calls[0].page.resolve({ turns: [turn('1', now)], nextCursor: null });
  await tick();
  assert.equal(current.title, 'latest');
  assert.ok(current.turns.some(value => value.id === '2'));
  coordinator.close();
});

test('control-only snapshots do not restart a slow history page or regress the latest controls', async () => {
  let current = { ...base, turns: [turn('1', now)], historyNextCursor: 'before:1' } as Session;
  const page = deferred<{ turns: Turn[]; nextCursor: string | null }>();
  let signal!: AbortSignal, calls = 0;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, (_cursor, value) => {
    calls++; signal = value; return page.promise;
  }, () => {}, 0);
  coordinator.accept(current);
  const snapshot = { ...base, title: 'old', turns: [turn('3', now)], historyNextCursor: 'before:3' };
  coordinator.accept(snapshot);
  coordinator.accept({ ...snapshot, title: 'latest' });
  assert.equal(current.title, 'latest');
  assert.equal(calls, 1);
  assert.equal(signal.aborted, false);
  page.resolve({ turns: [turn('1', now), turn('2', now)], nextCursor: null });
  await tick();
  assert.equal(current.title, 'latest');
  assert.equal(current.historyNextCursor, 'before:1');
  coordinator.accept({ ...snapshot, title: 'even newer' });
  assert.equal(current.historyNextCursor, 'before:1');
  coordinator.close();
});

test('rebinding aborts old manual and automatic pages and advances the new history cursor', async () => {
  let current = { ...base, turns: [turn('1', now)], historyNextCursor: 'before:1' } as Session;
  const calls: { signal: AbortSignal; page: ReturnType<typeof deferred<{ turns: Turn[]; nextCursor: string | null }>> }[] = [];
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, (_cursor, signal) => {
    const page = deferred<{ turns: Turn[]; nextCursor: string | null }>(); calls.push({ signal, page }); return page.promise;
  }, () => {}, 0);
  coordinator.accept(current);
  const oldManual = coordinator.loadOlder();
  coordinator.accept({ ...base, turns: [turn('3', now)], historyNextCursor: 'before:3' });
  coordinator.accept({ ...base, threadId: 'new-thread', turns: [turn('new', now)], historyNextCursor: 'before:new' });
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, true);
  calls[0].page.resolve({ turns: [turn('old', now)], nextCursor: null });
  await oldManual;
  const newManual = coordinator.loadOlder();
  calls[2].page.resolve({ turns: [turn('new-older', now)], nextCursor: null });
  await newManual;
  coordinator.accept({ ...base, threadId: 'new-thread', title: 'updated', turns: [turn('newer', now)], historyNextCursor: 'before:newer' });
  calls[3].page.resolve({ turns: [turn('new-older', now), turn('new', now)], nextCursor: null });
  await tick();
  assert.equal(current.historyNextCursor, null);
  assert.ok(!current.turns.some(value => value.id === 'old'));
  coordinator.close();
});

test('an initial read cannot publish across two binding changes back to the same thread', async () => {
  let current: Session = base;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    async () => assert.fail('unexpected older page'), () => {}, 0);
  coordinator.accept(base);
  const oldResponse = deferred<Session>();
  const oldRead = oldResponse.promise.then(coordinator.beginInitialRead());
  coordinator.accept({ ...base, threadId: 'other-thread' });
  coordinator.accept({ ...base, title: 'rebound' });
  oldResponse.resolve({ ...base, turns: [turn('old', now)] });
  await oldRead;
  assert.equal(current.title, 'rebound');
  assert.equal(current.turns.length, 0);

  coordinator.beginInitialRead()({ ...current, turns: [turn('current', now)] });
  assert.deepEqual(current.turns.map(value => value.id), ['current']);
  coordinator.close();
});

test('stable terminal snapshot retries a failed page without another SSE event', async () => {
  const running = { ...turn('1', now), status: 'running' as const };
  let current = { ...base, turns: [running], historyNextCursor: null } as Session;
  let calls = 0;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, async () => {
    if (++calls === 1) throw new Error('temporary');
    return { turns: [{ ...running, status: 'completed' as const }], nextCursor: null };
  }, () => {}, 1);
  coordinator.accept(current);
  coordinator.accept({ ...base, turns: [turn('3', now)], historyNextCursor: 'before:3' });
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(calls, 2);
  assert.equal(current.turns.find(value => value.id === '1')?.status, 'completed');
  coordinator.close();
});

test('exhausted retries leave the gap reachable and explain how to recover', async () => {
  let current = { ...base, turns: [turn('1', now)], historyNextCursor: 'before:1' } as Session;
  let error = '';
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    async () => { throw new Error('offline'); }, value => { error = String(value); }, 0);
  coordinator.accept(current);
  coordinator.accept({ ...base, turns: [turn('3', now)], historyNextCursor: 'before:3' });
  await tick();
  assert.equal(current.historyNextCursor, 'before:3');
  assert.match(error, /刷新页面重试/);
  coordinator.close();
});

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

test('a connected Host page supplies the bottom cursor when metadata did not have one', async t => {
  const latest = turn('latest', now);
  let current: Session = { ...base, agentKind: 'claude-code', turns: [latest] };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    async () => assert.fail('unexpected older page'), error => assert.fail(String(error)), 0);
  t.after(() => coordinator.close());
  coordinator.accept(current);
  coordinator.accept({ ...current, historyNextCursor: 'before:latest' });
  await tick();
  assert.equal(current.historyNextCursor, 'before:latest');
});

test('a size-limited SSE first page fetches the missing middle before preserving the older cursor', async () => {
  const local = { ...base, settings: { ...base.settings, executionMode: 'local' as const } };
  const entries = Array.from({ length: 22 }, (_, i) => turn(String(i + 1), new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()));
  entries[21].items[0] = { id: 'large', type: 'agent_message', text: 'x'.repeat(1024 * 1024 + 1) };
  const previous = { ...local, turns: entries.slice(0, 20), historyNextCursor: 'before:1' };
  const incoming = { ...local, turns: [entries[21]], historyNextCursor: 'before:22' };
  const cursors: string[] = [];
  const result = await reconcileHostHistory(previous, incoming, async cursor => {
    cursors.push(cursor);
    return { turns: entries.slice(1, 21), nextCursor: 'before:2' };
  });
  assert.deepEqual(cursors, ['before:22']);
  assert.deepEqual(result.turns.map(value => value.id), entries.map(value => value.id));
  assert.equal(result.historyNextCursor, 'before:1');
});

test('an extra running turn outside the first-page boundary does not hide a gap', async () => {
  const local = { ...base, settings: { ...base.settings, executionMode: 'local' as const } };
  const entries = Array.from({ length: 5 }, (_, i) => turn(String(i + 1), new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()));
  const running = { ...entries[1], status: 'running' as const };
  const previous = { ...local, turns: [entries[0], running], historyNextCursor: null };
  const incoming = { ...local, turns: [running, entries[4]], historyNextCursor: 'before:5' };
  const result = await reconcileHostHistory(previous, incoming, async cursor => {
    assert.equal(cursor, 'before:5');
    return { turns: [running, entries[2], entries[3]], nextCursor: 'before:2' };
  });
  assert.deepEqual(result.turns.map(value => value.id), entries.map(value => value.id));
});

test('reconnect catches up multiple pages and resolves displaced running turns and their questions', async () => {
  const local = { ...base, settings: { ...base.settings, executionMode: 'local' as const } };
  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    const entries = Array.from({ length: 7 }, (_, i) => turn(String(i + 1), new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()));
    const question = { id: 'q', questions: [{ title: 'Continue?' }], createdAt: now, blocking: true };
    const running = { ...entries[0], status: 'running' as const, userInputRequests: [{ ...question, status: 'pending' as const }] };
    const finished = { ...running, status, userInputRequests: [{ ...question, status: 'answered' as const, answer: 'expired' }] };
    const previous = { ...local, turns: [running, entries[1]], historyNextCursor: 'before:1' };
    const incoming = { ...local, turns: entries.slice(5), historyNextCursor: 'before:6' };
    const pages = new Map([
      ['before:6', { turns: entries.slice(3, 5), nextCursor: 'before:4' }],
      ['before:4', { turns: entries.slice(1, 3), nextCursor: 'before:2' }],
      ['before:2', { turns: [finished], nextCursor: null }],
    ]);
    const cursors: string[] = [];
    const result = await reconcileHostHistory(previous, incoming, async cursor => {
      cursors.push(cursor);
      return pages.get(cursor)!;
    });
    assert.deepEqual(cursors, ['before:6', 'before:4', 'before:2']);
    assert.deepEqual(result.turns.map(value => value.id), entries.map(value => value.id));
    assert.equal(result.turns[0].status, status);
    assert.equal(result.turns[0].userInputRequests?.[0].status, 'answered');
    assert.equal(result.historyNextCursor, 'before:1');
  }
});

test('same timestamp older page stays before the tail across repeated snapshots', async () => {
  const tail = { ...base, turns: [turn('B', now)], historyNextCursor: 'before:B' };
  let current: Session | null = null;
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    async () => ({ turns: [turn('A', now)], nextCursor: null }), error => assert.fail(String(error)));
  coordinator.accept(tail);
  await coordinator.loadOlder();
  const ids = () => current?.turns.map(value => value.id);
  assert.deepEqual(ids(), ['A', 'B']);
  coordinator.accept(tail);
  assert.deepEqual(ids(), ['A', 'B']);
  coordinator.close();
});

test('terminal Claude history advances completion evidence along with late text', async () => {
  const previous: Session = { ...base, agentKind: 'claude-code', turns: [{ ...turn('A', now), items: [] }] };
  const result = await reconcileHostHistory(previous, { ...previous, turns: [{ ...turn('A', now), completedAt: now }] }, assert.fail);
  assert.equal(result.turns[0].completedAt, now);
});

test('overlapping server order wins over timestamps and contradictory refreshes cannot reorder displayed IDs', () => {
  const a = turn('A', '2026-02-01T09:00:00+08:00');
  const b = turn('B', '2026-02-01T02:00:00Z');
  const c = turn('C', '');
  const current = { ...base, turns: [a, c] };
  const merged = mergeSession(current, { ...base, turns: [a, b, b, c] });
  assert.deepEqual(merged.turns.map(t => t.id), ['A', 'B', 'C']);
  assert.deepEqual(mergeSession(merged, { ...base, turns: [c, b, a] }).turns.map(t => t.id), ['A', 'B', 'C']);
});

test('a tail revision never chases a page, even during a manual read with a concurrent append', async () => {
  const entries = Array.from({ length: 54 }, (_, i) => turn(String(i), now));
  const older = deferred<SessionTurnPage>();
  let requests = 0;
  let current: Session = { ...base, agentKind: 'claude-code', turns: entries.slice(33, 53), hasMore: true,
    historyNextCursor: 'before:33', historyRevision: 'initial' };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; },
    async cursor => { requests++; assert.equal(cursor, 'before:33'); return older.promise; }, error => assert.fail(String(error)));
  coordinator.accept(current);
  const loading = coordinator.loadOlder();
  coordinator.accept({ ...current, turns: entries.slice(34), historyNextCursor: 'before:34', historyRevision: 'updated' });
  older.resolve({ turns: entries.slice(13, 33), nextCursor: 'before:13' });
  assert.equal(await loading, true);
  assert.deepEqual(current.turns.map(t => t.id), entries.slice(13).map(t => t.id));
  assert.equal(current.historyNextCursor, 'before:13');
  assert.equal(requests, 1);
  coordinator.close();
});

test('independent runs between common anchors use stable IDs without sorting either run', () => {
  const first = ['A', 'Z', 'B', 'D'], second = ['A', 'C', 'D'];
  for (const [left, right] of [[first, second], [second, first]])
    assert.deepEqual(mergeOrder(left, right, false), ['A', 'C', 'Z', 'B', 'D']);
});

test('a wider refresh does not reveal older turns ahead of the confirmed cursor', () => {
  let current: Session = { ...base, turns: [turn('B', now), turn('C', now)], historyNextCursor: 'before:B', hasMore: true };
  const coordinator = new HostHistoryCoordinator(() => current, value => { current = value; }, assert.fail, error => assert.fail(String(error)));
  coordinator.accept(current);
  coordinator.accept({ ...current, turns: [turn('A', now), ...current.turns], historyNextCursor: null, hasMore: false });
  assert.deepEqual(current.turns.map(t => t.id), ['B', 'C']);
  assert.equal(current.historyNextCursor, 'before:B');
  assert.equal(current.hasMore, true);
  coordinator.close();
});

test('Claude reconnects preserve tool progress independently of prompt completion', () => {
  const snapshot = (output: string, status: Turn['status'] = 'running', pending = false): Session => ({
    ...base, agentKind: 'claude-code', hasMore: false, status, turns: [{ ...turn('web', now), status, items: [
      { id: 'T', type: 'command_execution', command: 'pwd', aggregated_output: output, status: pending ? 'in_progress' : 'completed' },
    ] }],
  });
  const first = snapshot('/tmp'), last = snapshot('/tmp/new', 'completed');
  let visible = first, direct = first;
  const coordinator = new HostHistoryCoordinator(() => visible, next => { visible = next; },
    async () => assert.fail('unexpected page'), error => assert.fail(String(error)));
  for (const [page, expected] of [[first, first], [snapshot(''), first], [snapshot('/t'), first],
    [snapshot('', 'running', true), first], [last, last], [first, last]]) {
    coordinator.accept(page);
    direct = mergeSession(direct, page);
    for (const session of [direct, visible]) {
      assert.deepEqual(session.turns[0].items, expected.turns[0].items);
      assert.equal(session.turns[0].status, expected.status);
      assert.equal(session.status, expected.status);
    }
  }
  coordinator.close();
  for (const next of [{ ...snapshot(''), id: 'other' }, { ...snapshot(''), threadId: 'other' }])
    assert.deepEqual(mergeSession(visible, next), next);
});

test('a late ACP result can replace a preview without reopening its prompt', () => {
  const tool = { type: 'command_execution' as const, id: 'T', command: 'pwd', status: 'in_progress' as const, aggregated_output: 'preview' };
  const final = { ...tool, status: 'completed' as const, aggregated_output: '/tmp' };
  for (const status of ['failed', 'cancelled', 'completed'] as const) {
    const prompt = { ...turn('web', now), status, items: [tool] };
    const current: Session = { ...base, agentKind: 'claude-code', status, turns: [prompt] };
    const next = mergeSession(current, { ...current, turns: [{ ...prompt, items: [final] }] });
    assert.deepEqual(next.turns[0].items, [final]);
    assert.equal(next.turns[0].status, status);
    assert.deepEqual(mergeSession(next, current).turns[0].items, [final]);
  }
});

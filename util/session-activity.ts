import type { Session, SessionActivity, Turn } from '../protocol/types.js';

export function currentForegroundTurn(turns: Turn[]): Turn | undefined {
  let latest: Turn | undefined;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.turnOrigin === 'task_notification') continue;
    if (turn.status === 'running') return turn;
    latest ??= turn;
  }
  return latest;
}

export function sessionStatusFromTurns(turns: Turn[]): Session['status'] {
  return currentForegroundTurn(turns)?.status ?? 'idle';
}

export function sessionActivity(session: Pick<Session, 'status' | 'turns' | 'archivedAt'>): SessionActivity {
  const latestTurn = currentForegroundTurn(session.turns);
  return {
    status: session.status,
    hasPendingInput: !session.archivedAt && session.status !== 'unknown'
      && (latestTurn?.userInputRequests?.some(request => request.status === 'pending'
        && (!request.blocking || latestTurn.status === 'running')) ?? false),
  };
}

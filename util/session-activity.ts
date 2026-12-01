import type { Session, SessionActivity, Turn } from '../protocol/types.js';

export function sessionStatusFromTurns(turns: Turn[]): Session['status'] {
  return turns.some(turn => turn.status === 'running') ? 'running' : turns.at(-1)?.status ?? 'idle';
}

export function sessionActivity(session: Pick<Session, 'status' | 'turns' | 'archivedAt'>): SessionActivity {
  const latestTurn = session.turns.at(-1);
  return {
    status: session.status,
    hasPendingInput: !session.archivedAt && session.status !== 'unknown'
      && (latestTurn?.userInputRequests?.some(request => request.status === 'pending'
        && (!request.blocking || latestTurn.status === 'running')) ?? false),
  };
}

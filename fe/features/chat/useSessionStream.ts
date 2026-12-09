import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session, SessionTurnPage, StreamMessage, Turn } from '../../../protocol/types';
import { applySdkEvent } from '../../../util/session-events';
import { api, errorMessage } from '../../lib/api';
import { markPageLoad, pageLoadFailure } from '../../lib/page-load';
import { collectNativeUserInputAnswers, withNativeUserInput, type NativeUserInputAnswers } from '../../../util/user-input';

function applyStream(current: Session | null, data: StreamMessage): Session | null {
  if (data.type === 'snapshot' || data.type === 'state') return data.session;
  if (!current) return current;
  const next = applySdkEvent(current, data.turnId, data.event);
  // The server event is live only for this connected page. Do not let a later
  // history replay turn it into a durable chat message.
  if (data.event.type !== 'turn.failed') return next;
  return { ...next, turns: next.turns.map(turn => turn.id === data.turnId && !turn.codexAccepted
    ? { ...turn, clientFailure: true as const } : turn) };
}

/** Keep only a failed submission created by this still-open browser page. */
function preserveClientFailures(canonical: Session, current: Session | null): Session {
  if (!current || current.id !== canonical.id) return canonical;
  const turns = canonical.turns.map(turn => {
    const previous = current.turns.find(candidate => candidate.id === turn.id || (turn.nativeTurnId && candidate.nativeTurnId === turn.nativeTurnId));
    // Covers failures where the runtime exits before it can emit `turn.failed`.
    return turn.status === 'failed' && !turn.codexAccepted && previous?.status === 'running'
      ? { ...turn, clientFailure: true as const } : turn;
  });
  const missing = current.turns.filter(turn => turn.clientFailure
    && !turns.some(other => other.id === turn.id
      || (turn.nativeTurnId && (other.id === turn.nativeTurnId || other.nativeTurnId === turn.nativeTurnId))));
  if (!missing.length && turns.every((turn, index) => turn === canonical.turns[index])) return canonical;
  return { ...canonical, turns: [...turns, ...missing].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
}

export function mergeSession(current: Session | null, incoming: Session, hostHistory = false): Session {
  if (!current || current.id !== incoming.id || (incoming.settings.executionMode !== 'sandbox' && !hostHistory)) return preserveClientFailures(incoming, current);
  if (current.threadId && current.threadId !== incoming.threadId) return incoming;
  const key = (turn: Turn) => turn.nativeTurnId ?? turn.id;
  const turns = new Map(current.turns.map(turn => [key(turn), turn]));
  const turnIds = new Map(current.turns.map(turn => [turn.id, key(turn)]));
  for (const turn of incoming.turns) {
    // Acceptance adds a native ID to an existing CoCell turn. Match either
    // identity and remove the old key before reindexing the merged turn.
    const previousKey = turns.has(key(turn)) ? key(turn) : turnIds.get(turn.id);
    const previous = previousKey === undefined ? undefined : turns.get(previousKey);
    const previousInputs = previous?.additionalUserInputs;
    const incomingInputs = turn.additionalUserInputs;
    const additionalUserInputs = !previousInputs ? incomingInputs : !incomingInputs ? previousInputs
      : previousInputs.every((value, index) => incomingInputs[index] === value) ? incomingInputs
        : incomingInputs.every((value, index) => previousInputs[index] === value) ? previousInputs : incomingInputs;
    const merged = previous ? { ...previous, ...turn,
      prompt: turn.prompt || previous.prompt,
      additionalUserInputs,
      additionalUserInputPositions: additionalUserInputs === incomingInputs
        ? turn.additionalUserInputPositions ?? previous.additionalUserInputPositions : previous.additionalUserInputPositions,
      items: turn.items.length ? turn.items : previous.items } : turn;
    if (previousKey !== undefined) turns.delete(previousKey);
    turns.set(key(merged), merged);
    turnIds.set(merged.id, key(merged));
  }
  const merged: Session = { ...incoming, turns: [...turns.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt)),
    ...(incoming.threadId === current.threadId && !incoming.contextUsage && current.contextUsage
      ? { contextUsage: current.contextUsage } : {}),
    historyNextCursor: current.historyNextCursor !== undefined && (current.historyNextCursor !== null || current.turns.length > 0)
      ? current.historyNextCursor : incoming.historyNextCursor };
  const answers: NativeUserInputAnswers = new Map();
  collectNativeUserInputAnswers(merged.turns, answers);
  merged.turns = merged.turns.map(turn => withNativeUserInput(turn, answers));
  return preserveClientFailures(merged, current);
}

export async function reconcileHostHistory(current: Session, incoming: Session, fetchPage: (cursor: string) => Promise<SessionTurnPage>): Promise<Session> {
  if (current.id !== incoming.id || current.threadId !== incoming.threadId || !current.turns.length
    || incoming.historyNextCursor === undefined || incoming.historyError) return mergeSession(current, incoming, true);
  const matches = (a: Turn, b: Turn) => a.id === b.id || Boolean(a.nativeTurnId && (a.nativeTurnId === b.id || a.nativeTurnId === b.nativeTurnId))
    || Boolean(b.nativeTurnId && b.nativeTurnId === a.id);
  // The first page can also contain an older running turn outside its cursor
  // boundary. That extra turn does not prove the intervening pages overlap.
  const anchor = incoming.historyNextCursor?.startsWith('before:') ? incoming.historyNextCursor.slice(7) : undefined;
  const boundary = anchor ? incoming.turns.findIndex(turn => turn.id === anchor) : 0;
  const firstPage = boundary < 0 ? [] : incoming.turns.slice(boundary);
  const newest = current.turns.at(-1)!;
  let connected = firstPage.some(turn => matches(turn, newest));
  const pending = current.turns.filter(turn => turn.status === 'running'
    && !incoming.turns.some(next => matches(turn, next)));
  let cursor = incoming.historyNextCursor;
  const visited = new Set<string>();
  const pages: SessionTurnPage[] = [];
  while (cursor && (!connected || pending.length)) {
    if (visited.has(cursor)) throw new Error('历史分页位置重复，请刷新页面重试');
    visited.add(cursor);
    const page = await fetchPage(cursor);
    pages.push(page);
    if (page.turns.some(turn => matches(turn, newest))) connected = true;
    for (let index = pending.length - 1; index >= 0; index--) {
      if (page.turns.some(turn => matches(turn, pending[index]))) pending.splice(index, 1);
    }
    cursor = page.nextCursor;
  }
  let result = current;
  for (const page of pages.reverse()) result = mergeSession(result, { ...incoming, turns: page.turns }, true);
  return mergeSession(result, incoming, true);
}

export function useSessionStream({ selected, enabled, historyReady = true, native = false, nativeHistoryManaged = false, hostHistory = false, onState, onError }: {
  selected: string | null;
  enabled: boolean;
  historyReady?: boolean;
  native?: boolean;
  /** The native WebSocket hook owns the quiet-boundary bootstrap history read. */
  nativeHistoryManaged?: boolean;
  hostHistory?: boolean;
  onState: () => Promise<void>;
  onError: (error: string) => void;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [connected, setConnected] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const historyReadyRef = useRef(historyReady);
  historyReadyRef.current = historyReady;
  const canonicalHistory = useRef<string | null>(null);
  if (!historyReady) canonicalHistory.current = null;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // Callers may recreate these handlers while refreshing workspace state. Keep
  // the EventSource lifecycle tied to the selected session, not callback
  // identity; otherwise a state event can cause a disconnect/reconnect loop.
  const onStateRef = useRef(onState);
  const onErrorRef = useRef(onError);
  const enqueueHostHistory = useRef<((incoming: Session, initialRead?: boolean) => void) | null>(null);
  useEffect(() => { onStateRef.current = onState; }, [onState]);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);
  useEffect(() => {
    // Wait until saved selections have been validated before showing history.
    if (!enabled) return;
    setSession(null); setConnected(false); setLoadingOlder(false); loadingOlderRef.current = false;
    canonicalHistory.current = null;
    setLoadingHistory(Boolean(selected));
    if (!selected) { localStorage.removeItem('codex-session'); return; }
    localStorage.setItem('codex-session', selected);
    if (nativeHistoryManaged) { setLoadingHistory(false); return; }
    if (native) return;
    let alive = true;
    let revision = 0;
    let historyKey: string | null = null;
    let workspaceKey: string | null = null;
    let hostSnapshot: Session | null = null;
    let hostQueue: Promise<void> = Promise.resolve();
    const hostRequests = new AbortController();
    const enqueueHost = (incoming: Session, initialRead = false) => {
      hostQueue = hostQueue.then(async () => {
        if (!alive || (initialRead && hostSnapshot?.turns.length)) return;
        try {
          const next = hostSnapshot ? await reconcileHostHistory(hostSnapshot, incoming, cursor => api<SessionTurnPage>(
            `/api/sessions/${encodeURIComponent(selected)}/turns?cursor=${encodeURIComponent(cursor)}`,
            { signal: AbortSignal.any([hostRequests.signal, AbortSignal.timeout(30000)]) })) : incoming;
          if (!alive) return;
          hostSnapshot = next;
          setSession(current => mergeSession(current, next, true));
        } catch (error) {
          if (!alive) return;
          // Keep the new cursor reachable so the user can still fill the
          // gap if a catch-up request fails; a later event retries it.
          setSession(current => ({ ...mergeSession(current, incoming, true), historyNextCursor: incoming.historyNextCursor }));
          onErrorRef.current(errorMessage(error));
        }
      });
    };
    if (hostHistory) enqueueHostHistory.current = enqueueHost;
    const source = new EventSource(`/api/sessions/${selected}/events`);
    source.onopen = () => { if (alive) setConnected(true); };
    source.onerror = () => { if (alive) setConnected(false); };
    source.onmessage = event => {
      if (!alive) return;
      try {
        const data = JSON.parse(event.data) as StreamMessage;
        let refreshHistory = false;
        let refreshWorkspace = false;
        let turnChanged = true;
        if (data.type === 'snapshot' || data.type === 'state') {
          const latest = data.session.turns.at(-1);
          const nextKey = JSON.stringify([data.session.status, latest?.id, latest?.status]);
          turnChanged = nextKey !== historyKey;
          // Reading native history updates sandbox metadata and emits state.
          // Only a turn transition should trigger another history read.
          refreshHistory = !hostHistory && historyReadyRef.current && data.type === 'state' && nextKey !== historyKey && data.session.status !== 'running';
          historyKey = nextKey;
          const nextWorkspaceKey = JSON.stringify([nextKey, data.session.title, data.session.archivedAt,
            data.session.sandbox?.id, data.session.sandbox?.status]);
          refreshWorkspace = data.type === 'state' && nextWorkspaceKey !== workspaceKey;
          workspaceKey = nextWorkspaceKey;
        }
        if (turnChanged) ++revision;
        const eventRevision = revision;
        if (hostHistory && (data.type === 'state' || data.type === 'snapshot')) {
          enqueueHost(data.session);
        } else setSession(current => data.type === 'state' || data.type === 'snapshot'
          ? mergeSession(current, canonicalHistory.current === selected
            ? { ...data.session, historyError: current?.historyError } : data.session, hostHistory) : applyStream(current, data));
        if (refreshWorkspace) void onStateRef.current().catch(() => {});
        if (refreshHistory) {
          // Native history now includes the completed call and its block costs.
          // Keep a failed local submission visible until a real page reload.
          void api<Session>(`/api/sessions/${selected}`).then(value => {
            if (!alive || revision !== eventRevision || !historyReadyRef.current) return;
            canonicalHistory.current = selected;
            setSession(current => alive && revision === eventRevision ? mergeSession(current, value) : current);
          }).catch(error => { if (alive && revision === eventRevision) onErrorRef.current(errorMessage(error)); });
        }
      } catch { onErrorRef.current('会话事件解析失败，请刷新页面重试。'); }
    };
    return () => { alive = false; hostRequests.abort(); if (enqueueHostHistory.current === enqueueHost) enqueueHostHistory.current = null; source.close(); };
  }, [selected, enabled, native, nativeHistoryManaged, hostHistory]);

  // Open the conversation immediately through SSE, but defer native history
  // reads while the project's runtime is still being created or resumed.
  useEffect(() => {
    if (!enabled || !selected || !historyReady || nativeHistoryManaged) return;
    let alive = true;
    setLoadingHistory(true);
    api<Session>(`/api/sessions/${selected}`)
      .then(value => { if (alive) {
        markPageLoad('historyReadyMs', selected); canonicalHistory.current = selected;
        if (hostHistory && enqueueHostHistory.current) enqueueHostHistory.current(value, true);
        else setSession(current => mergeSession(current, value, hostHistory));
      } })
      .catch(error => { if (alive) { pageLoadFailure('history', 'failed', selected); onErrorRef.current(errorMessage(error)); } })
      .finally(() => { if (alive) setLoadingHistory(false); });
    return () => { alive = false; };
  }, [selected, enabled, historyReady, nativeHistoryManaged, hostHistory]);

  const loadOlder = async (beforeMerge?: () => void) => {
    const cursor = session?.historyNextCursor;
    const id = selected;
    if (!id || !cursor || loadingOlderRef.current) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await api<SessionTurnPage>(
        `/api/sessions/${encodeURIComponent(id)}/turns?cursor=${encodeURIComponent(cursor)}`);
      if (native) page.turns = page.turns.map(turn => turn.nativeTurnId ? { ...turn, id: turn.nativeTurnId } : turn);
      if (selectedRef.current !== id) return false;
      beforeMerge?.();
      setSession(current => {
        if (current?.id !== id) return current;
        return { ...mergeSession(current, { ...current, turns: page.turns }, hostHistory), historyNextCursor: page.nextCursor };
      });
      return true;
    } catch (error) { if (selectedRef.current === id) onErrorRef.current(errorMessage(error)); return false; }
    finally { loadingOlderRef.current = false; setLoadingOlder(false); }
  };

  const updateSession = useCallback((value: Session | null | ((current: Session | null) => Session | null)) => {
    setSession(current => {
      const next = typeof value === 'function' ? value(current) : value;
      return next && next !== current ? mergeSession(current, next, hostHistory) : next;
    });
  }, [hostHistory]);

  return { session, setSession: updateSession, connected, loadOlder, loadingOlder, loadingHistory };
}

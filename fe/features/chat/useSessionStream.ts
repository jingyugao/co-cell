import { useCallback, useEffect, useRef, useState } from 'react';
import { coversHistoryTurn, mergeSession, sameTurn } from './sessionReducer';
export { mergeOrder, mergeSession } from './sessionReducer';
import type { Session, SessionTurnPage, StreamMessage, Turn } from '../../../protocol/types';
import { applySdkEvent } from '../../../util/session-events';
import { api, errorMessage } from '../../lib/api';
import { markPageLoad, pageLoadFailure } from '../../lib/page-load';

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

function historyBoundary(turns: Turn[], cursor: Session['historyNextCursor']): number {
  if (!cursor?.startsWith('before:')) return -1;
  const id = cursor.slice(7);
  return turns.findIndex(turn => turn.id === id || turn.nativeTurnId === id
    || turn.additionalUserInputPositions?.some(position => position.itemId === id));
}

function sameHistoryCursor(turns: Turn[], left: Session['historyNextCursor'], right: Session['historyNextCursor']): boolean {
  if (left === right) return true;
  const boundary = historyBoundary(turns, left);
  return boundary >= 0 && boundary === historyBoundary(turns, right);
}

function firstHistoryPage(session: Session): Turn[] {
  // The first page may also carry an older running turn outside its boundary.
  if (!session.historyNextCursor) return session.turns;
  const boundary = historyBoundary(session.turns, session.historyNextCursor);
  return boundary < 0 ? [] : session.turns.slice(boundary);
}

function keepHistoryRange(turns: Turn[], boundary: number, running: Turn[]): Turn[] {
  return [...turns.slice(0, boundary).filter(turn => running.some(previous => sameTurn(turn, previous))),
    ...turns.slice(boundary)];
}

function withinLoadedHistory(anchor: Session, incoming: Session, displayed: Session): Session {
  const bottom = historyBoundary(incoming.turns, anchor.historyNextCursor);
  if (bottom < 0) return incoming;
  const running = displayed.turns.filter(turn => turn.status === 'running');
  return { ...incoming, turns: keepHistoryRange(incoming.turns, bottom, running) };
}

function mergeHostHistory(current: Session | null, incoming: Session, live = false, older = false): Session {
  return mergeSession(current, incoming, true, older, live ? 'live' : 'catchup');
}

export async function reconcileHostHistory(current: Session, incoming: Session, fetchPage: (cursor: string) => Promise<SessionTurnPage>,
  displayed = current): Promise<Session> {
  if (current.id !== incoming.id || current.threadId !== incoming.threadId || !current.turns.length
    || incoming.historyNextCursor === undefined || incoming.historyError) return mergeHostHistory(current, incoming, true);
  const firstPage = firstHistoryPage(incoming);
  const newest = current.turns.at(-1)!;
  let connected = firstPage.some(turn => coversHistoryTurn(turn, newest));
  // An overlapping first page only proves continuity. Older loaded turns can
  // still change under that page, including answers and late notifications.
  const refreshOlder = incoming.agentKind === 'claude-code' && incoming.historyRevision !== undefined
    && incoming.historyRevision !== current.historyRevision;
  const bottom = current.historyNextCursor;
  let reachedBottom = historyBoundary(firstPage, bottom) >= 0;
  const running = displayed.turns.filter(turn => turn.status === 'running');
  let pending = running.filter(turn => !incoming.turns.some(next => sameTurn(turn, next)));
  let cursor = incoming.historyNextCursor;
  const visited = new Set<string>();
  const pages: Turn[][] = [];
  while (cursor && (!connected || pending.length || (refreshOlder && !reachedBottom))) {
    if (visited.has(cursor)) throw new Error('历史分页位置重复，请刷新页面重试');
    visited.add(cursor);
    const page = await fetchPage(cursor);
    const boundary = historyBoundary(page.turns, bottom);
    const turns = reachedBottom ? keepHistoryRange(page.turns, page.turns.length, pending)
      : boundary < 0 ? page.turns : keepHistoryRange(page.turns, boundary, pending);
    pages.push(turns);
    reachedBottom ||= boundary >= 0;
    if (turns.some(turn => coversHistoryTurn(turn, newest))) connected = true;
    pending = pending.filter(turn => !turns.some(next => sameTurn(turn, next)));
    cursor = page.nextCursor;
  }
  if ((incoming.historyNextCursor && !connected) || (refreshOlder && bottom && !reachedBottom))
    throw new Error('历史分页位置已变化，请重新加载');
  let result = current;
  if (pages.length) result = mergeHostHistory(result, { ...incoming, turns: pages.reverse().flat() }, false, true);
  return mergeHostHistory(result, withinLoadedHistory(current, incoming, displayed), true);
}

/** Coordinates a single contiguous history anchor with manual and automatic reads. */
export class HostHistoryCoordinator {
  private anchor: Session | null = null;
  private active: AbortController | null = null;
  private manual: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private revision = 0;
  private bindingRevision = 0;
  private historyKey = '';
  private latest: Session | null = null;

  constructor(private readonly get: () => Session | null, private readonly publish: (session: Session) => void,
    private readonly fetchPage: (cursor: string, signal: AbortSignal) => Promise<SessionTurnPage>,
    private readonly onError: (error: unknown) => void, private readonly retries = 2) {}

  beginInitialRead() {
    const bindingRevision = this.bindingRevision;
    return (incoming: Session) => {
      const anchor = this.anchor;
      if (this.closed || bindingRevision !== this.bindingRevision || anchor?.turns.length) return;
      // The first SSE snapshot may have arrived while the HTTP read was in flight.
      if (anchor && (anchor.id !== incoming.id || anchor.threadId !== incoming.threadId)) return;
      this.accept(incoming);
    };
  }

  accept(incoming: Session) {
    if (this.closed) return;
    if (incoming.hasMore !== undefined || this.anchor?.hasMore !== undefined) {
      const current = this.get();
      const same = current && current.id === incoming.id && current.threadId === incoming.threadId;
      // A disconnected tail cannot establish continuity. Restart at its
      // cursor instead of joining disjoint windows or chasing earlier pages.
      const reset = same && !incoming.historyError && incoming.hasMore && current.turns.length &&
        !incoming.turns.some(turn => current.turns.some(old => sameTurn(old, turn)));
      if (!same || reset) { this.manual?.abort(); this.manual = null; ++this.bindingRevision; }
      const previous = same && !reset && current.turns.length ? current : null;
      const snapshot = previous ? withinLoadedHistory(previous, incoming, previous) : incoming;
      this.anchor = mergeHostHistory(previous, snapshot, true);
      this.publish(this.anchor);
      return;
    }
    const key = JSON.stringify([incoming.id, incoming.threadId, incoming.historyNextCursor, incoming.historyRevision, incoming.historyError, incoming.turns]);
    this.latest = incoming;
    if (key === this.historyKey) {
      const current = this.get();
      const snapshot = this.anchor && current ? withinLoadedHistory(this.anchor, incoming, current) : incoming;
      this.publish(mergeHostHistory(current, snapshot, true));
      return;
    }
    this.historyKey = key;
    this.active?.abort();
    this.active = null;
    clearTimeout(this.timer);
    const revision = ++this.revision;
    const anchor = this.anchor;
    if (anchor && (anchor.id !== incoming.id || anchor.threadId !== incoming.threadId)) {
      ++this.bindingRevision;
      this.manual?.abort();
      this.manual = null;
    }
    if (!anchor || anchor.id !== incoming.id || anchor.threadId !== incoming.threadId || !anchor.turns.length) {
      this.anchor = mergeSession(anchor, incoming, true);
      this.publish(mergeSession(this.get(), incoming, true));
      return;
    }
    const current = this.get();
    const merged = mergeHostHistory(current, withinLoadedHistory(anchor, incoming, current ?? anchor), true);
    const newest = anchor.turns.at(-1)!;
    const overlaps = firstHistoryPage(incoming).some(turn => coversHistoryTurn(turn, newest));
    // Only a gap needs the first page's temporary cursor. A revision refresh
    // of connected history keeps the loaded bottom available for manual reads.
    const bottom = anchor.historyNextCursor === undefined ? merged.historyNextCursor : anchor.historyNextCursor;
    this.publish({ ...merged, historyNextCursor: overlaps || incoming.historyError
      ? bottom : incoming.historyNextCursor ?? bottom });
    const run = async (remaining: number) => {
      const controller = new AbortController();
      this.active = controller;
      try {
        const next = await reconcileHostHistory(this.anchor ?? anchor, incoming,
          cursor => this.fetchPage(cursor, controller.signal), this.get() ?? anchor);
        if (this.closed || controller.signal.aborted || revision !== this.revision) return;
        this.active = null;
        const snapshot = this.latest ?? incoming;
        const combined = mergeHostHistory(this.get(), { ...snapshot, turns: next.turns });
        // A manual read may have advanced the connected bottom during catch-up.
        const bottom = this.anchor?.historyNextCursor;
        this.anchor = { ...combined, historyNextCursor: bottom === undefined ? next.historyNextCursor : bottom };
        this.publish(this.anchor);
      } catch (error) {
        if (this.closed || controller.signal.aborted || revision !== this.revision) return;
        this.active = null;
        this.onError(remaining > 0 ? error : new Error(`${errorMessage(error)}；历史追赶失败，请刷新页面重试。`));
        if (remaining > 0) this.timer = setTimeout(() => { void run(remaining - 1); }, 1000);
      }
    };
    void run(this.retries);
  }

  async loadOlder(beforeMerge?: () => void) {
    const initial = this.get();
    const cursor = initial?.historyNextCursor;
    if (initial?.hasMore === false || !cursor || this.manual || this.closed) return false;
    const startedAtBottom = sameHistoryCursor(initial.turns, cursor, this.anchor?.historyNextCursor);
    const controller = new AbortController();
    this.manual = controller;
    try {
      const page = await this.fetchPage(cursor, controller.signal);
      if (initial?.hasMore && page.nextCursor === cursor) throw new Error('历史分页位置重复，请重试');
      if (this.closed || controller.signal.aborted) return false;
      const current = this.get();
      if (!current || current.id !== initial?.id || current.threadId !== initial.threadId) return false;
      const anchor = this.anchor;
      const atBottom = sameHistoryCursor(current.turns, cursor, anchor?.historyNextCursor);
      const atVisibleCursor = sameHistoryCursor(current.turns, cursor, current.historyNextCursor);
      // Catch-up may already have filled the gap this request was reading.
      // Its response can still update displayed turns within the confirmed range.
      const filledGap = !atBottom && !atVisibleCursor && !startedAtBottom && anchor
        && sameHistoryCursor(current.turns, anchor.historyNextCursor, current.historyNextCursor)
        && historyBoundary(anchor.turns, cursor) >= 0;
      if (!atBottom && !atVisibleCursor && !filledGap) return false;
      const bottom = historyBoundary(page.turns, anchor?.historyNextCursor);
      let turns = page.turns;
      if (filledGap) turns = turns.filter(turn => current.turns.some(previous => sameTurn(turn, previous)));
      else if (!atBottom && bottom >= 0)
        turns = keepHistoryRange(turns, bottom, current.turns.filter(turn => turn.status === 'running'));
      beforeMerge?.();
      const merged = mergeSession(current, { ...current, turns }, true, true);
      const newest = anchor?.turns.at(-1);
      const closesGap = !atBottom && atVisibleCursor && newest && turns.some(turn => coversHistoryTurn(turn, newest));
      if (anchor && atBottom)
        this.anchor = { ...mergeHostHistory(anchor, { ...anchor, turns }, false, true), historyNextCursor: page.nextCursor };
      else if (anchor && closesGap) this.anchor = { ...merged, historyNextCursor: anchor.historyNextCursor };
      const historyNextCursor = atVisibleCursor
        ? closesGap ? anchor?.historyNextCursor : page.nextCursor : current.historyNextCursor;
      this.publish({ ...merged, historyNextCursor,
        hasMore: initial?.hasMore === undefined ? current.hasMore : !!historyNextCursor });
      return true;
    } catch (error) { if (!this.closed && !controller.signal.aborted) this.onError(error); return false; }
    finally { if (this.manual === controller) this.manual = null; }
  }

  close() { this.closed = true; this.active?.abort(); this.manual?.abort(); clearTimeout(this.timer); }
}

export function useSessionStream({ selected, enabled, historyReady = true, native = false, nativeHistoryManaged = false, pagedHistory = false, onState, onError }: {
  selected: string | null;
  enabled: boolean;
  historyReady?: boolean;
  native?: boolean;
  /** The native WebSocket hook owns the quiet-boundary bootstrap history read. */
  nativeHistoryManaged?: boolean;
  pagedHistory?: boolean;
  onState: () => Promise<void>;
  onError: (error: string) => void;
}) {
  const [session, setSessionState] = useState<Session | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const setSession = (value: Session | null | ((current: Session | null) => Session | null)) => {
    const next = typeof value === 'function' ? value(sessionRef.current) : value;
    sessionRef.current = next;
    setSessionState(next);
  };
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
  const historyCoordinator = useRef<HostHistoryCoordinator | null>(null);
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
    const historyRead = new AbortController();
    let historyKey: string | null = null;
    let workspaceKey: string | null = null;
    const coordinator = pagedHistory ? new HostHistoryCoordinator(() => sessionRef.current, setSession,
      (cursor, signal) => api<SessionTurnPage>(`/api/sessions/${encodeURIComponent(selected)}/turns?cursor=${encodeURIComponent(cursor)}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }),
      error => onErrorRef.current(errorMessage(error))) : null;
    if (coordinator) historyCoordinator.current = coordinator;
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
          refreshHistory = !pagedHistory && historyReadyRef.current && data.type === 'state' && nextKey !== historyKey && data.session.status !== 'running';
          historyKey = nextKey;
          const nextWorkspaceKey = JSON.stringify([nextKey, data.session.title, data.session.archivedAt,
            data.session.sandbox?.id, data.session.sandbox?.status]);
          refreshWorkspace = data.type === 'state' && nextWorkspaceKey !== workspaceKey;
          workspaceKey = nextWorkspaceKey;
        }
        if (turnChanged) ++revision;
        const eventRevision = revision;
        if (pagedHistory && (data.type === 'state' || data.type === 'snapshot')) {
          coordinator?.accept(data.session);
        } else setSession(current => data.type === 'state' || data.type === 'snapshot'
          ? mergeSession(current, canonicalHistory.current === selected
            ? { ...data.session, historyError: current?.historyError } : data.session, pagedHistory) : applyStream(current, data));
        if (refreshWorkspace) void onStateRef.current().catch(() => {});
        if (refreshHistory) {
          // Native history now includes the completed call and its block costs.
          // Keep a failed local submission visible until a real page reload.
          void api<Session>(`/api/sessions/${selected}`, { signal: historyRead.signal }).then(value => {
            if (!alive || revision !== eventRevision || !historyReadyRef.current) return;
            canonicalHistory.current = selected;
            setSession(current => alive && revision === eventRevision ? mergeSession(current, value) : current);
          }).catch(error => { if (alive && revision === eventRevision) onErrorRef.current(errorMessage(error)); });
        }
      } catch { onErrorRef.current('会话事件解析失败，请刷新页面重试。'); }
    };
    return () => { alive = false; historyRead.abort(); coordinator?.close(); if (historyCoordinator.current === coordinator) historyCoordinator.current = null; source.close(); };
  }, [selected, enabled, native, nativeHistoryManaged, pagedHistory]);

  // Open the conversation immediately through SSE, but defer native history
  // reads while the project's runtime is still being created or resumed.
  useEffect(() => {
    if (!enabled || !selected || !historyReady || nativeHistoryManaged) return;
    let alive = true;
    const controller = new AbortController();
    const acceptInitial = pagedHistory ? historyCoordinator.current?.beginInitialRead() : undefined;
    setLoadingHistory(true);
    api<Session>(`/api/sessions/${selected}`, { signal: controller.signal })
      .then(value => { if (alive) {
        markPageLoad('historyReadyMs', selected); canonicalHistory.current = selected;
        if (acceptInitial) acceptInitial(value);
        else setSession(current => mergeSession(current, value, pagedHistory));
      } })
      .catch(error => { if (alive) { pageLoadFailure('history', 'failed', selected); onErrorRef.current(errorMessage(error)); } })
      .finally(() => { if (alive) setLoadingHistory(false); });
    return () => { alive = false; controller.abort(); };
  }, [selected, enabled, historyReady, nativeHistoryManaged, pagedHistory]);

  const loadOlder = async (beforeMerge?: () => void) => {
    const cursor = session?.historyNextCursor;
    const id = selected;
    if (!id || !cursor || session?.hasMore === false || loadingOlderRef.current) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      if (pagedHistory && historyCoordinator.current) return await historyCoordinator.current.loadOlder(beforeMerge);
      const page = await api<SessionTurnPage>(
        `/api/sessions/${encodeURIComponent(id)}/turns?cursor=${encodeURIComponent(cursor)}`, { signal: AbortSignal.timeout(30000) });
      if (native) page.turns = page.turns.map(turn => turn.nativeTurnId ? { ...turn, id: turn.nativeTurnId } : turn);
      if (selectedRef.current !== id || sessionRef.current?.threadId !== session.threadId ||
        sessionRef.current?.historyNextCursor !== cursor) return false;
      if (page.nextCursor === cursor) throw new Error('历史分页位置重复，请重试');
      beforeMerge?.();
      setSession(current => {
        if (current?.id !== id) return current;
        return { ...mergeSession(current, { ...current, turns: page.turns }, true, true), hasMore: !!page.nextCursor, historyNextCursor: page.nextCursor };
      });
      return true;
    } catch (error) { if (selectedRef.current === id) onErrorRef.current(errorMessage(error)); return false; }
    finally { loadingOlderRef.current = false; setLoadingOlder(false); }
  };

  const updateSession = useCallback((value: Session | null | ((current: Session | null) => Session | null)) => {
    setSession(current => {
      const next = typeof value === 'function' ? value(current) : value;
      return next && next !== current ? mergeSession(current, next, pagedHistory) : next;
    });
  }, [pagedHistory]);

  return { session, setSession: updateSession, connected, loadOlder, loadingOlder, loadingHistory };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ThreadItem } from '../../../protocol/agent-protocol';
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
    const previousKey = turnIds.get(turn.id) ?? key(turn);
    const previous = turns.get(previousKey) ?? turns.get(key(turn));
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
    turns.delete(previousKey);
    turns.delete(key(turn));
    turns.set(key(merged), merged);
    turnIds.set(merged.id, key(merged));
  }
  const merged: Session = { ...incoming, turns: [...turns.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt)),
    ...(incoming.threadId === current.threadId && !incoming.contextUsage && current.contextUsage
      ? { contextUsage: current.contextUsage } : {}),
    historyRevision: incoming.historyRevision ?? current.historyRevision,
    historyNextCursor: current.historyNextCursor !== undefined && (current.historyNextCursor !== null || current.turns.length > 0)
      ? current.historyNextCursor : incoming.historyNextCursor };
  const answers: NativeUserInputAnswers = new Map();
  collectNativeUserInputAnswers(merged.turns, answers);
  merged.turns = merged.turns.map(turn => withNativeUserInput(turn, answers));
  return preserveClientFailures(merged, current);
}

function sameTurn(a: Turn, b: Turn): boolean {
  return a.id === b.id || Boolean(a.nativeTurnId && (a.nativeTurnId === b.id || a.nativeTurnId === b.nativeTurnId))
    || Boolean(b.nativeTurnId && b.nativeTurnId === a.id);
}

function isTerminal(status: Turn['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function extendClaudeHistoryItem(current: ThreadItem, item: ThreadItem): ThreadItem {
  if ((current.type === 'agent_message' || current.type === 'reasoning') && item.type === current.type
    && item.text.length > current.text.length && item.text.startsWith(current.text)) return { ...current, text: item.text };
  if (current.type === 'command_execution' && item.type === 'command_execution' && current.command === item.command
    && item.status !== 'in_progress' && (current.status === 'in_progress' || current.status === item.status)
    && item.aggregated_output.startsWith(current.aggregated_output)) {
    return { ...current, status: item.status, aggregated_output: item.aggregated_output };
  }
  if (current.type === 'mcp_tool_call' && item.type === 'mcp_tool_call' && current.server === item.server && current.tool === item.tool
    && item.status !== 'in_progress' && (current.status === 'in_progress' || current.status === item.status)
    && !current.result && item.result) return { ...current, status: item.status, result: item.result };
  return current;
}

function extendClaudeHistoryItems(current: Turn, turn: Turn): ThreadItem[] {
  const nativeId = turn.nativeTurnId ?? turn.id;
  // Claude projects the user record as completed before all assistant records
  // arrive. IDs synthesized from record indexes cannot prove continuity.
  if (turn.status !== 'completed' || nativeId !== (current.nativeTurnId ?? current.id)
    || nativeId.startsWith('native-record-')) return current.items;

  const items: ThreadItem[] = [];
  const seen = new Set<string>();
  let index = 0;
  for (const item of turn.items) {
    if (!item.id || item.id.startsWith('native-record-') || seen.has(item.id)) return current.items;
    seen.add(item.id);
    const displayed = current.items[index];
    if (displayed?.id === item.id) {
      if (displayed.type !== item.type) return current.items;
      items.push(extendClaudeHistoryItem(displayed, item));
      index++;
    } else {
      items.push(item);
    }
  }
  // The page must account for every displayed item in its existing order.
  return index === current.items.length ? items : current.items;
}

function advanceClaudeHistoryAnswers(current: Turn, turn: Turn): Turn['userInputRequests'] {
  const requests = current.userInputRequests;
  if (!requests?.length || !turn.userInputRequests?.length) return requests;
  const answered = new Map(turn.userInputRequests.filter(request => request.status === 'answered')
    .map(request => [request.id, request]));
  const merged = requests.map(request => {
    if (request.status === 'answered') return request;
    const answer = answered.get(request.id);
    return answer ? { ...request, ...answer } : request;
  });
  return merged.some((request, index) => request !== requests[index]) ? merged : requests;
}

function reconcileHistoryTurn(turn: Turn, current: Turn | undefined, claude: boolean): Turn {
  if (!current) return turn;
  if (isTerminal(current.status)) {
    if (!claude) return current;
    // An async reply can be delivered by a later turn after this one ends.
    const userInputRequests = advanceClaudeHistoryAnswers(current, turn);
    const items = extendClaudeHistoryItems(current, turn);
    const nativeTurnId = current.nativeTurnId ?? (current.id === turn.id ? turn.nativeTurnId : undefined);
    return items === current.items && userInputRequests === current.userInputRequests && nativeTurnId === current.nativeTurnId
      ? current : { ...current, items, userInputRequests, nativeTurnId };
  }
  if (!isTerminal(turn.status)) return current;

  const requests = new Map(current.userInputRequests?.filter(request => !request.blocking || request.status !== 'pending')
    .map(request => [request.id, request]));
  for (const request of turn.userInputRequests ?? []) {
    if (request.status === 'pending') continue;
    const previous = requests.get(request.id);
    if (!previous || previous.status === 'pending' || (previous.status === 'queued' && request.status === 'answered'))
      requests.set(request.id, request);
  }
  return { ...turn, id: current.id, nativeTurnId: current.nativeTurnId ?? turn.nativeTurnId,
    userInputRequests: requests.size ? [...requests.values()] : undefined };
}

function reconcileHistoryPageTurns(current: Session, turns: Turn[]): Turn[] {
  const turnIndexes = new Map<string, number>();
  current.turns.forEach((turn, index) => {
    if (!turnIndexes.has(turn.id)) turnIndexes.set(turn.id, index);
    if (turn.nativeTurnId && !turnIndexes.has(turn.nativeTurnId)) turnIndexes.set(turn.nativeTurnId, index);
  });
  const claude = current.agentKind === 'claude-code';
  return turns.map(turn => {
    const idMatch = turnIndexes.get(turn.id);
    const nativeMatch = turn.nativeTurnId ? turnIndexes.get(turn.nativeTurnId) : undefined;
    const index = idMatch ?? nativeMatch;
    return reconcileHistoryTurn(turn, index === undefined ? undefined : current.turns[index], claude);
  });
}

export async function reconcileHostHistory(current: Session, incoming: Session, fetchPage: (cursor: string) => Promise<SessionTurnPage>,
  displayed = current): Promise<Session> {
  if (current.id !== incoming.id || current.threadId !== incoming.threadId || !current.turns.length
    || incoming.historyNextCursor === undefined || incoming.historyError) return mergeSession(current, incoming, true);
  // The first page can also contain an older running turn outside its cursor
  // boundary. That extra turn does not prove the intervening pages overlap.
  const anchor = incoming.historyNextCursor?.startsWith('before:') ? incoming.historyNextCursor.slice(7) : undefined;
  const boundary = anchor ? incoming.turns.findIndex(turn => turn.id === anchor || turn.nativeTurnId === anchor) : 0;
  const firstPage = boundary < 0 ? [] : incoming.turns.slice(boundary);
  const newest = current.turns.at(-1)!;
  let connected = firstPage.some(turn => sameTurn(turn, newest));
  // An overlapping first page only proves continuity. Older loaded turns can
  // still change under that page, including answers and late notifications.
  const refreshOlder = incoming.agentKind === 'claude-code' && incoming.historyRevision !== undefined
    && incoming.historyRevision !== current.historyRevision;
  // Catch-up exposes its new first-page cursor while it runs. The displayed
  // turns and the last connected anchor still describe the loaded extent.
  const oldest = displayed.turns[0];
  const hasOlder = current.historyNextCursor !== null && displayed.historyNextCursor !== null;
  const reachesDisplayed = (turns: Turn[]) => hasOlder && !!oldest && turns.some(turn => sameTurn(turn, oldest));
  let refreshing = refreshOlder && !reachesDisplayed(firstPage);
  const pending = current.turns.filter(turn => turn.status === 'running'
    && !incoming.turns.some(next => sameTurn(turn, next)));
  let cursor = incoming.historyNextCursor;
  const visited = new Set<string>();
  const pages: SessionTurnPage[] = [];
  while (cursor && (!connected || pending.length || refreshing)) {
    if (visited.has(cursor)) throw new Error('历史分页位置重复，请刷新页面重试');
    visited.add(cursor);
    const page = await fetchPage(cursor);
    pages.push(page);
    if (page.turns.some(turn => sameTurn(turn, newest))) connected = true;
    if (refreshing && reachesDisplayed(page.turns)) refreshing = false;
    for (let index = pending.length - 1; index >= 0; index--) {
      if (page.turns.some(turn => sameTurn(turn, pending[index]))) pending.splice(index, 1);
    }
    cursor = page.nextCursor;
  }
  let result = current;
  for (const page of pages.reverse()) {
    const turns = incoming.agentKind === 'claude-code' ? reconcileHistoryPageTurns(result, page.turns) : page.turns;
    result = mergeSession(result, { ...incoming, turns }, true);
  }
  const merged = mergeSession(result, incoming, true);
  return refreshOlder ? { ...merged, historyNextCursor: cursor } : merged;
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
    const key = JSON.stringify([incoming.id, incoming.threadId, incoming.historyNextCursor, incoming.historyRevision, incoming.historyError, incoming.turns]);
    this.latest = incoming;
    if (key === this.historyKey) {
      this.publish(mergeSession(this.get(), incoming, true));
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
    if (incoming.historyRevision !== undefined && incoming.historyRevision !== anchor.historyRevision) {
      this.manual?.abort();
      this.manual = null;
    }
    const merged = mergeSession(current, incoming, true);
    // This boundary stays reachable until the new page is connected to the
    // anchor. A manual request started against an older boundary cannot move it.
    this.publish({ ...merged, historyNextCursor: incoming.historyNextCursor ?? merged.historyNextCursor });
    const run = async (remaining: number) => {
      const controller = new AbortController();
      this.active = controller;
      try {
        const next = await reconcileHostHistory(anchor, incoming, cursor => this.fetchPage(cursor, controller.signal), current ?? anchor);
        if (this.closed || controller.signal.aborted || revision !== this.revision) return;
        this.active = null;
        const newest = this.latest ?? incoming;
        const caughtUp = mergeSession(next, newest, true);
        this.anchor = caughtUp;
        const latest = this.get();
        // Manual pagination may have filled in a turn since catch-up started.
        const combined = latest?.agentKind === 'claude-code'
          ? mergeSession(latest, { ...caughtUp, turns: reconcileHistoryPageTurns(latest, caughtUp.turns) }, true)
          : mergeSession(mergeSession(latest, next, true), newest, true);
        this.publish({ ...combined, historyNextCursor: latest?.historyNextCursor === incoming.historyNextCursor
          ? next.historyNextCursor : latest?.historyNextCursor });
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
    if (!cursor || this.manual || this.closed) return false;
    const controller = new AbortController();
    this.manual = controller;
    try {
      const page = await this.fetchPage(cursor, controller.signal);
      if (this.closed || controller.signal.aborted) return false;
      const current = this.get();
      if (!current || current.id !== initial?.id || current.threadId !== initial.threadId) return false;
      beforeMerge?.();
      const turns = reconcileHistoryPageTurns(current, page.turns);
      const merged = mergeSession(current, { ...current, turns }, true);
      this.publish({ ...merged, historyNextCursor: current.historyNextCursor === cursor ? page.nextCursor : current.historyNextCursor });
      // When no catch-up is in flight, manual pagination also advances the
      // contiguous anchor used by the next snapshot.
      if (!this.active && this.anchor && this.anchor.historyNextCursor === cursor && current.historyNextCursor === cursor)
        this.anchor = { ...mergeSession(this.anchor, { ...this.anchor, turns }, true), historyNextCursor: page.nextCursor };
      return true;
    } catch (error) { if (!this.closed && !controller.signal.aborted) this.onError(error); return false; }
    finally { if (this.manual === controller) this.manual = null; }
  }

  close() { this.closed = true; this.active?.abort(); this.manual?.abort(); clearTimeout(this.timer); }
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
  const hostCoordinator = useRef<HostHistoryCoordinator | null>(null);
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
    const coordinator = hostHistory ? new HostHistoryCoordinator(() => sessionRef.current, setSession,
      (cursor, signal) => api<SessionTurnPage>(`/api/sessions/${encodeURIComponent(selected)}/turns?cursor=${encodeURIComponent(cursor)}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }),
      error => onErrorRef.current(errorMessage(error))) : null;
    if (coordinator) hostCoordinator.current = coordinator;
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
          coordinator?.accept(data.session);
        } else setSession(current => data.type === 'state' || data.type === 'snapshot'
          ? mergeSession(current, canonicalHistory.current === selected
            ? { ...data.session, historyError: current?.historyError } : data.session, hostHistory) : applyStream(current, data));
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
    return () => { alive = false; historyRead.abort(); coordinator?.close(); if (hostCoordinator.current === coordinator) hostCoordinator.current = null; source.close(); };
  }, [selected, enabled, native, nativeHistoryManaged, hostHistory]);

  // Open the conversation immediately through SSE, but defer native history
  // reads while the project's runtime is still being created or resumed.
  useEffect(() => {
    if (!enabled || !selected || !historyReady || nativeHistoryManaged) return;
    let alive = true;
    const controller = new AbortController();
    const acceptInitial = hostHistory ? hostCoordinator.current?.beginInitialRead() : undefined;
    setLoadingHistory(true);
    api<Session>(`/api/sessions/${selected}`, { signal: controller.signal })
      .then(value => { if (alive) {
        markPageLoad('historyReadyMs', selected); canonicalHistory.current = selected;
        if (acceptInitial) acceptInitial(value);
        else setSession(current => mergeSession(current, value, hostHistory));
      } })
      .catch(error => { if (alive) { pageLoadFailure('history', 'failed', selected); onErrorRef.current(errorMessage(error)); } })
      .finally(() => { if (alive) setLoadingHistory(false); });
    return () => { alive = false; controller.abort(); };
  }, [selected, enabled, historyReady, nativeHistoryManaged, hostHistory]);

  const loadOlder = async (beforeMerge?: () => void) => {
    const cursor = session?.historyNextCursor;
    const id = selected;
    if (!id || !cursor || loadingOlderRef.current) return false;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      if (hostHistory && hostCoordinator.current) return await hostCoordinator.current.loadOlder(beforeMerge);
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

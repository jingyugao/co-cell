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
  return { ...canonical, turns: [...turns, ...missing] };
}

// Merge two server-ordered subsequences. Never move displayed keys. When a
// snapshot contradicts their order, only accept updates to known identities.
export function mergeOrder(existing: string[], incoming: string[], older: boolean): string[] {
  const positions = new Map(existing.map((id, i) => [id, i]));
  const result: string[] = [];
  let start = 0;
  let pending: string[] = [];
  for (const id of new Set(incoming)) {
    const index = positions.get(id);
    if (index === undefined) { pending.push(id); continue; }
    if (index < start) return existing;
    // Two independent runs between the same anchors have no server-defined
    // order relative to one another. Break that tie by stable ID only.
    const gap = existing.slice(start, index);
    if (start > 0 && pending.length && gap.length && pending[0] < gap[0]) result.push(...pending, ...gap, id);
    else result.push(...gap, ...pending, id);
    pending = [];
    start = index + 1;
  }
  const rest = existing.slice(start);
  return older ? result.concat(pending, rest) : result.concat(rest, pending);
}

function hasAsyncQuestion(turn: Turn, id: string) {
  return !id.startsWith('request_user_input:') && turn.items.some(item =>
    item.id === id && item.type === 'agent_message' && item.delivery === 'async' && item.questions?.length);
}

export function mergeSession(current: Session | null, incoming: Session, hostHistory = false, older = false,
  source: 'live' | 'catchup' | 'manual' = older ? 'manual' : 'live'): Session {
  const claude = incoming.agentKind === 'claude-code';
  if (!current || current.id !== incoming.id
    || (!claude && incoming.settings.executionMode !== 'sandbox' && !hostHistory && incoming.hasMore === undefined)) return preserveClientFailures(incoming, current);
  if (current.threadId && current.threadId !== incoming.threadId) return incoming;
  const key = (turn: Turn) => turn.nativeTurnId ?? turn.id;
  const turns = new Map(current.turns.map(turn => [key(turn), turn]));
  const order = [...turns.keys()];
  const aliases = new Map(current.turns.flatMap(turn => [[turn.id, key(turn)], [key(turn), key(turn)]] as const));
  const received: string[] = [];
  const absorbed = new Set<string>();
  for (const turn of incoming.turns) {
    const slot = aliases.get(key(turn)) ?? aliases.get(turn.id) ?? key(turn);
    const old = aliases.get(turn.id);
    if (old && old !== slot) absorbed.add(old);
    received.push(slot);
    const previous = turns.get(claude && old ? old : slot);
    const merged = claude || source === 'manual'
      ? reconcileHistoryTurn(turn, previous, claude, source === 'live')
      : turn;
    const next = !claude && previous ? mergeSdkTurn(previous, merged) : merged;
    if (!claude && hostHistory && incoming.settings.executionMode === 'sandbox' && previous?.id === turn.id && next.userInputRequests) {
      // An older SSE frame can arrive after the HTTP receipt or native history.
      next.userInputRequests = next.userInputRequests.map(request => {
        if (request.status === 'answered' || request.blocking || !hasAsyncQuestion(next, request.id)) return request;
        const old = previous.userInputRequests?.find(item => item.id === request.id);
        if (old?.status === 'answered') return old;
        return old?.deliveryStatus === 'accepted' && request.status === 'pending' ? old : request;
      });
    }
    turns.set(slot, next);
    aliases.set(next.id, slot);
    aliases.set(key(next), slot);
  }
  const ordered = mergeOrder(order.filter(id => !absorbed.has(id)), received.filter(id => !absorbed.has(id)), older).map(id => turns.get(id)!);
  const steers = new Set(incoming.agentKind === 'claude-code'
    ? [...turns.values()].flatMap(turn => turn.additionalUserInputPositions?.map(position => position.itemId) ?? []) : []);
  const merged: Session = { ...incoming, turns: ordered.filter(turn => turn.nativeTurnId || !steers.has(turn.id)),
    hasMore: current.turns.length ? current.hasMore ?? incoming.hasMore : incoming.hasMore,
    ...(incoming.threadId === current.threadId && !incoming.contextUsage && current.contextUsage
      ? { contextUsage: current.contextUsage } : {}),
    historyRevision: incoming.historyRevision ?? current.historyRevision,
    historyNextCursor: current.historyNextCursor !== undefined && (current.historyNextCursor !== null || current.turns.length > 0)
      ? current.historyNextCursor : incoming.historyNextCursor };
  if (claude && incoming.status === 'running' && incoming.turns.some(turn => turn.status === 'running')
    && !merged.turns.some(turn => turn.status === 'running') && isTerminal(current.status))
    merged.status = current.status;
  const answers: NativeUserInputAnswers = new Map();
  collectNativeUserInputAnswers(merged.turns, answers);
  merged.turns = merged.turns.map(turn => withNativeUserInput(turn, answers));
  return preserveClientFailures(merged, current);
}

function mergeSdkTurn(previous: Turn, turn: Turn): Turn {
  const previousInputs = previous.additionalUserInputs;
  const incomingInputs = turn.additionalUserInputs;
  const additionalUserInputs = !previousInputs ? incomingInputs : !incomingInputs ? previousInputs
    : previousInputs.every((value, index) => incomingInputs[index] === value) ? incomingInputs
      : incomingInputs.every((value, index) => previousInputs[index] === value) ? previousInputs : incomingInputs;
  const items = turn.items.length ? turn.items : previous.items;
  return { ...previous, ...turn,
    ...(previous.turnOrigin === 'terminal' && turn.nativeTurnId && { turnOrigin: turn.turnOrigin }),
    prompt: turn.prompt || previous.prompt,
    additionalUserInputs,
    additionalUserInputPositions: additionalUserInputs === incomingInputs
      ? turn.additionalUserInputPositions ?? previous.additionalUserInputPositions : previous.additionalUserInputPositions,
    items };
}

function sameTurn(a: Turn, b: Turn): boolean {
  return a.id === b.id || Boolean(a.nativeTurnId && (a.nativeTurnId === b.id || a.nativeTurnId === b.nativeTurnId))
    || Boolean(b.nativeTurnId && b.nativeTurnId === a.id);
}

function coversHistoryTurn(turn: Turn, previous: Turn): boolean {
  return sameTurn(turn, previous) || Boolean(turn.additionalUserInputPositions?.some(position => position.itemId === previous.id));
}

function isTerminal(status: Turn['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function mergeClaudeSteers(current: Turn, incoming: Turn, items: ThreadItem[]): Pick<Turn, 'additionalUserInputs' | 'additionalUserInputPositions'> {
  const previous = current.additionalUserInputs, next = incoming.additionalUserInputs;
  const hasPrefix = (values: string[], prefix: string[]) => prefix.every((text, index) => values[index] === text);
  const additionalUserInputs = previous && (!next || hasPrefix(previous, next)) ? previous : next;
  if (!additionalUserInputs?.length || (!current.additionalUserInputPositions && !incoming.additionalUserInputPositions))
    return { additionalUserInputs };

  const indexes = new Map<string, number>();
  items.forEach((item, index) => indexes.set(item.id, indexes.has(item.id) ? -1 : index));
  const remap = (source: Turn, position: NonNullable<Turn['additionalUserInputPositions']>[number] | undefined) => {
    if (!position || items === source.items) return position;
    const boundary = position.beforeItemIndex;
    const right = Boolean(position.itemId && boundary < source.items.length);
    if (!right && boundary === 0) return position;
    const anchor = source.items[right ? boundary : boundary - 1];
    const index = anchor && indexes.get(anchor.id);
    if (index !== undefined && index >= 0 && items[index].type === anchor.type)
      return { ...position, beforeItemIndex: right ? index : index + 1 };
  };
  const previousMatches = previous && (hasPrefix(additionalUserInputs, previous) || hasPrefix(previous, additionalUserInputs));
  const nextMatches = next && (hasPrefix(additionalUserInputs, next) || hasPrefix(next, additionalUserInputs));
  const additionalUserInputPositions = additionalUserInputs.map((_, index) => {
    const old = previousMatches && index < previous.length ? remap(current, current.additionalUserInputPositions?.[index]) : undefined;
    const update = nextMatches && index < next.length ? remap(incoming, incoming.additionalUserInputPositions?.[index]) : undefined;
    if (old?.itemId) return update?.itemId === old.itemId && items.length === incoming.items.length ? update : old;
    return update ?? old ?? { beforeItemIndex: items.length };
  });
  return { additionalUserInputs, additionalUserInputPositions };
}

function extendClaudeHistoryItem(current: ThreadItem, item: ThreadItem): ThreadItem {
  if ((current.type === 'agent_message' || current.type === 'reasoning') && item.type === current.type
    && item.text.length > current.text.length && item.text.startsWith(current.text)) return { ...current, text: item.text };
  if (current.type === 'command_execution' && item.type === 'command_execution') {
    // The tool can finish before the prompt. Accept the final result over a
    // preview, then allow only compatible extensions of that same result.
    const finished = current.status !== 'in_progress';
    if (finished && item.status !== current.status) return current;
    if (current.command && item.command && item.command !== current.command) return finished ? current : item;
    const output = item.aggregated_output;
    return { ...current, ...item, command: item.command || current.command,
      aggregated_output: output.startsWith(current.aggregated_output) || (!finished && item.status !== 'in_progress' && output)
        ? output : current.aggregated_output };
  }
  if (current.type === 'mcp_tool_call' && item.type === 'mcp_tool_call' && current.server === item.server && current.tool === item.tool) {
    if (current.status === 'in_progress') return { ...item, result: item.result ?? current.result };
    if (current.status === item.status && !current.result && item.result) return { ...current, result: item.result };
  }
  return current;
}

function extendClaudeHistoryItems(current: Turn, turn: Turn): ThreadItem[] {
  const nativeId = turn.nativeTurnId ?? turn.id;
  // Claude projects the user record as completed before all assistant records
  // arrive. IDs synthesized from record indexes cannot prove continuity.
  const terminalWebPage = turn.id === current.id && isTerminal(turn.status) && turn.status === current.status;
  if ((isTerminal(current.status) && turn.status !== 'completed' && !terminalWebPage) || nativeId !== (current.nativeTurnId ?? current.id)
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

function remapClaudeQuestion(request: NonNullable<Turn['userInputRequests']>[number], source: ThreadItem[], items: ThreadItem[]) {
  if (!request.beforeItemIndex || source === items) return request;
  const anchor = source[request.beforeItemIndex - 1];
  const index = anchor ? items.findIndex(item => item.id === anchor.id && item.type === anchor.type) : -1;
  return index < 0 || index + 1 === request.beforeItemIndex ? request : { ...request, beforeItemIndex: index + 1 };
}

function advanceClaudeHistoryAnswers(current: Turn, turn: Turn, items: ThreadItem[]): Turn['userInputRequests'] {
  const requests = current.userInputRequests;
  if (!requests?.length) return requests;
  const answered = new Map(turn.userInputRequests?.filter(request => request.status === 'answered')
    .map(request => [request.id, request]));
  const merged = requests.map(request => {
    const positioned = remapClaudeQuestion(request, current.items, items);
    if (request.status === 'answered') return positioned;
    const answer = answered.get(request.id);
    if (!answer) return positioned;
    return { ...positioned, ...remapClaudeQuestion(answer, turn.items, items),
      ...(positioned.beforeItemIndex !== undefined && { beforeItemIndex: positioned.beforeItemIndex }) };
  });
  return merged.some((request, index) => request !== requests[index]) ? merged : requests;
}

function reconcileHistoryTurn(turn: Turn, current: Turn | undefined, claude: boolean, live: boolean): Turn {
  if (!current) return turn;
  if (claude && turn.nativeTurnId === current.id && !current.nativeTurnId && turn.id !== current.id) {
    // The native projection can mark a turn completed while the web writer
    // still owns it. Adopt the web identity and controls once they arrive.
    const items = extendClaudeHistoryItems(turn, current);
    return { ...turn, items, ...mergeClaudeSteers(turn, current, items),
      userInputRequests: advanceClaudeHistoryAnswers(turn, current, items) };
  }
  if (claude && current.id === turn.id && !current.nativeTurnId && turn.nativeTurnId)
    current = { ...current, nativeTurnId: turn.nativeTurnId };
  const nativeCopy = claude && current.nativeTurnId === turn.id && current.id !== turn.id && !turn.nativeTurnId;
  if (isTerminal(current.status) || nativeCopy) {
    if (!claude) return current;
    // An async reply can be delivered by a later turn after this one ends.
    const items = extendClaudeHistoryItems(current, turn);
    const userInputRequests = advanceClaudeHistoryAnswers(current, turn, items);
    const incomingNotice = turn.taskNotification, currentNotice = current.taskNotification;
    const taskNotification = incomingNotice && currentNotice ? {
      ...currentNotice, ...incomingNotice,
      reporting: currentNotice.reporting === 'completed' ? 'completed' as const : incomingNotice.reporting,
      summary: incomingNotice.summary ?? currentNotice.summary,
      result: incomingNotice.result ?? currentNotice.result,
      report: incomingNotice.report ?? currentNotice.report,
    } : incomingNotice ?? currentNotice;
    const steers = nativeCopy ? mergeClaudeSteers(current, current, items) : mergeClaudeSteers(current, turn, items);
    return { ...current, items, ...steers, userInputRequests, taskNotification,
      ...(live && !nativeCopy && turn.id === current.id && turn.prompt && { prompt: turn.prompt }),
      ...(!nativeCopy && turn.status === current.status && turn.completedAt && (!current.completedAt ||
        Date.parse(turn.completedAt) > Date.parse(current.completedAt)) && { completedAt: turn.completedAt }) };
  }
  const terminal = isTerminal(turn.status);
  if (!live && !terminal) return current;
  const items = claude ? extendClaudeHistoryItems(current, turn) : turn.items;
  const requests = new Map(current.userInputRequests?.filter(request => !terminal || !request.blocking || request.status !== 'pending')
    .map(request => [request.id, claude ? remapClaudeQuestion(request, current.items, items) : request]));
  for (const request of turn.userInputRequests ?? []) {
    if (terminal && request.status === 'pending') continue;
    const previous = requests.get(request.id);
    if (!previous || previous.status === 'pending' || (previous.status === 'queued' && (request.status === 'answered' || (!terminal && request.status === 'queued'))))
      requests.set(request.id, claude ? remapClaudeQuestion(request, turn.items, items) : request);
  }
  if (claude) turn = { ...current, ...turn, items, prompt: turn.prompt || current.prompt, ...mergeClaudeSteers(current, turn, items) };
  return { ...turn, id: current.id, nativeTurnId: current.nativeTurnId ?? turn.nativeTurnId,
    userInputRequests: requests.size ? [...requests.values()] : undefined };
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

  const onUserInputAnswered = useCallback((updated: Session, turnId: string, requestId: string) => {
    setSession(current => {
      if (!current || current.id !== updated.id) return current;
      const centralCodex = pagedHistory && current.settings.executionMode === 'sandbox' && current.agentKind !== 'claude-code';
      if (centralCodex && current.threadId !== updated.threadId) return current;
      const merged = mergeSession(current, updated, pagedHistory);
      // Central Codex can acknowledge a steer before it appears in history. The
      // returned tail may even omit the original question on an older page.
      if (!centralCodex) return merged;
      return { ...merged, turns: merged.turns.map(turn => {
        if (turn.id !== turnId || !hasAsyncQuestion(turn, requestId)) return turn;
        return { ...turn, userInputRequests: turn.userInputRequests?.map(request =>
          request.id === requestId && request.status === 'pending' && !request.blocking
            ? { ...request, status: 'queued', deliveryStatus: 'accepted' } : request) };
      }) };
    });
  }, [pagedHistory]);

  return { session, onUserInputAnswered, setSession: updateSession, connected, loadOlder, loadingOlder, loadingHistory };
}

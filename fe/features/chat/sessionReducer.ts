import type { Session, Turn } from '../../../protocol/types';
import { provesInput } from '../../../deploy/box-wrap/acp/reducer.mjs';
import type { ThreadItem } from '../../../protocol/agent-protocol';
import { collectNativeUserInputAnswers, withNativeUserInput, type NativeUserInputAnswers } from '../../../util/user-input';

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

/** Single snapshot transition for initial reads, SSE, callbacks and older pages. */
export function mergeSession(current: Session | null, incoming: Session, hostHistory = false, older = false, source: 'live' | 'catchup' | 'manual' = older ? 'manual' : 'live'): Session {
  const claude = incoming.agentKind === 'claude-code';
  if (!current || current.id !== incoming.id || (current.threadId && current.threadId !== incoming.threadId)) {
    if (!claude) return preserveClientFailures(incoming, current);
    current = { ...incoming, turns: [] };
  }
  if (!claude && incoming.settings.executionMode !== 'sandbox' && !hostHistory && incoming.hasMore === undefined)
    return preserveClientFailures(incoming, current);
  const key = (turn: Turn) => turn.nativeTurnId ?? turn.id;
  const turns = new Map(current.turns.map(turn => [key(turn), turn]));
  const order = [...turns.keys()];
  const aliases = new Map(current.turns.flatMap(turn => [[turn.id, key(turn)], [key(turn), key(turn)]] as const));
  const received: string[] = [];
  const absorbed = new Set<string>();
  for (const snapshot of incoming.turns) {
    let turn = snapshot;
    const slot = aliases.get(key(turn)) ?? aliases.get(turn.id) ?? key(turn);
    const old = aliases.get(turn.id);
    if (old && old !== slot) absorbed.add(old);
    received.push(slot);
    const previous = turns.get(claude && old ? old : slot);
    if (claude || source === 'manual') turn = reconcileHistoryTurn(turn, previous, claude, source === 'live');
    const merged = !previous || claude ? turn : mergeSdkTurn(previous, turn);
    turns.set(slot, merged);
    aliases.set(merged.id, slot);
    aliases.set(key(merged), slot);
  }
  const ordered = mergeOrder(order.filter(id => !absorbed.has(id)), received.filter(id => !absorbed.has(id)), older).map(id => turns.get(id)!);
  const owners = new Map<string, Turn | null>();
  if (claude) for (const turn of ordered) {
    for (const { itemId } of turn.additionalUserInputPositions ?? []) {
      if (itemId) owners.set(itemId, owners.has(itemId) ? null : turn);
    }
  }
  const merged: Session = { ...incoming, turns: ordered.filter(turn => {
    const owner = owners.get(turn.id);
    return !owner || !provesInput(owner, turn);
  }),
    hasMore: current.turns.length ? current.hasMore ?? incoming.hasMore : incoming.hasMore,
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

function mergeSdkTurn(previous: Turn, turn: Turn): Turn {
  const prior = previous.additionalUserInputs;
  const next = turn.additionalUserInputs;
  const keep = prior && (!next || (prior.length > next.length && next.every((value, i) => prior[i] === value)));
  return { ...previous, ...turn, prompt: turn.prompt || previous.prompt,
    additionalUserInputs: keep ? prior : next,
    additionalUserInputPositions: keep ? previous.additionalUserInputPositions
      : turn.additionalUserInputPositions ?? previous.additionalUserInputPositions,
    items: turn.items.length ? turn.items : previous.items };
}

export function sameTurn(a: Turn, b: Turn): boolean {
  return a.id === b.id || Boolean(a.nativeTurnId && (a.nativeTurnId === b.id || a.nativeTurnId === b.nativeTurnId))
    || Boolean(b.nativeTurnId && b.nativeTurnId === a.id);
}

export function coversHistoryTurn(turn: Turn, previous: Turn): boolean {
  return sameTurn(turn, previous) || provesInput(turn, previous);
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
  if ((current.type === 'agent_message' || current.type === 'user_message' || current.type === 'reasoning') && item.type === current.type
    && item.text.length > current.text.length && item.text.startsWith(current.text)) return { ...current, text: item.text };
  if (current.type === 'command_execution' && item.type === 'command_execution' && current.command === item.command
    && item.status !== 'in_progress' && (current.status === 'in_progress' || current.status === item.status)
    && (!item.aggregated_output || item.aggregated_output.startsWith(current.aggregated_output))) {
    return { ...current, status: item.status, aggregated_output: item.aggregated_output || current.aggregated_output };
  }
  if (current.type === 'mcp_tool_call' && item.type === 'mcp_tool_call' && current.server === item.server && current.tool === item.tool
    && item.status !== 'in_progress' && (current.status === 'in_progress' || current.status === item.status)
    && (!current.result || !item.result || JSON.stringify(current.result) === JSON.stringify(item.result)))
    return { ...current, status: item.status, result: current.result ?? item.result };
  return current;
}

function extendClaudeHistoryItems(current: Turn, turn: Turn): ThreadItem[] {
  const nativeId = turn.nativeTurnId ?? turn.id;
  // Claude projects the user record as completed before all assistant records
  // arrive. IDs synthesized from record indexes cannot prove continuity.
  const terminalWebPage = turn.nativeTurnId && turn.id === current.id && isTerminal(turn.status) && turn.status === current.status;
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
      const running = !isTerminal(current.status);
      const tool = (item: ThreadItem) => item.type === 'command_execution' || item.type === 'mcp_tool_call';
      if (displayed.type !== item.type && !(running && tool(displayed) && tool(item))) return current.items;
      if (running && (item.type === 'todo_list' || (tool(item) && tool(displayed) &&
        (displayed.status === 'in_progress' || displayed.status === item.status)))) items.push(item);
      else items.push(extendClaudeHistoryItem(displayed, item));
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
  if (claude) {
    if (!live && !isTerminal(turn.status)) return current;
    const items = extendClaudeHistoryItems(current, turn);
    const requests = turn.userInputRequests?.map(request => remapClaudeQuestion(request, turn.items, items));
    turn = { ...current, ...turn, items, prompt: turn.prompt || current.prompt, ...mergeClaudeSteers(current, turn, items),
      userInputRequests: requests };
  }
  if (!isTerminal(turn.status)) return live ? turn : current;

  const requests = new Map(current.userInputRequests?.filter(request => !request.blocking || request.status !== 'pending')
    .map(request => [request.id, claude ? remapClaudeQuestion(request, current.items, turn.items) : request]));
  for (const request of turn.userInputRequests ?? []) {
    if (request.status === 'pending') continue;
    const previous = requests.get(request.id);
    if (!previous || previous.status === 'pending' || (previous.status === 'queued' && request.status === 'answered'))
      requests.set(request.id, request);
  }
  return { ...turn, id: current.id, nativeTurnId: current.nativeTurnId ?? turn.nativeTurnId,
    userInputRequests: requests.size ? [...requests.values()] : undefined };
}

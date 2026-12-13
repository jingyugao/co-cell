// ACP v1 has a message identity, but no identity for an individual text
// delta. Keep the legacy first block ID for transcript and billing links.
const chunks = new Map([
  ['agent_message_chunk', 'agent_message'],
  ['agent_thought_chunk', 'reasoning'],
  ['user_message_chunk', 'user_message'],
]);
const isTool = item => item.type === 'command_execution' || item.type === 'mcp_tool_call';
const terminal = status => status === 'completed' || status === 'failed';

function put(turn, index, item) {
  const items = turn.items.slice();
  items[index < 0 ? items.length : index] = item;
  return { ...turn, items };
}

function appendChunk(turn, update, type) {
  const { content, messageId, sessionUpdate } = update;
  const text = content?.type === 'text' ? content.text : content?.type ? '[此历史内容暂不支持显示]' : '';
  if (typeof text !== 'string' || !text) return turn;
  const base = sessionUpdate + ':' + (messageId || turn.id);
  const { items } = turn;
  const boundary = Math.max(0, turn.userInputRequests?.at(-1)?.beforeItemIndex ?? 0,
    turn.additionalUserInputPositions?.at(-1)?.beforeItemIndex ?? 0);
  // Different identified messages of the same sender can interleave.
  // A new visible block or an interaction closes the preceding run.
  for (let i = items.length - 1; i >= boundary; i--) {
    const item = items[i];
    if (item.type !== type) break;
    if (item.id === base || item.id === blockId(base, i))
      return put(turn, i, { ...item, text: item.text + text });
    if (!messageId) break;
  }
  const id = items.some(item => item.id === base) ? blockId(base, items.length) : base;
  return put(turn, -1, { id, type, text });
}

const blockId = (base, index) => 'acp-block:' + JSON.stringify([base, index]);

function toolPatch(previous, update) {
  const id = update.toolCallId;
  const name = update._meta?.claudeCode?.toolName ?? update.name;
  const status = terminal(previous?.status) ? previous.status : terminal(update.status) ? update.status : 'in_progress';
  const oldOutput = previous?.aggregated_output ?? previous?.result?.content[0]?.text;
  const content = update.content?.filter(part => part.type === 'content' && part.content?.type === 'text')
    .map(part => part.content.text).join('\n');
  const raw = update.rawOutput;
  const output = terminal(previous?.status) && update.status && update.status !== previous.status ? oldOutput
    : raw === undefined ? content ?? oldOutput : typeof raw === 'string' ? raw : JSON.stringify(raw);
  const input = update.rawInput ?? previous?.arguments;
  if (previous?.type === 'command_execution' || name === 'Bash' || update.kind === 'execute') {
    const command = typeof input?.command === 'string' ? input.command : previous?.command ?? '';
    return { id, type: 'command_execution', status, command, aggregated_output: output ?? '' };
  }
  return { id, type: 'mcp_tool_call', status, server: 'claude', tool: name ?? previous?.tool ?? update.title ?? 'tool',
    arguments: input ?? {}, ...(output !== undefined && { result: { content: [{ type: 'text', text: output }] } }) };
}

/** Fold one negotiated session/update into its owning prompt. No clocks or IO. */
export function reduceAcpUpdate(turn, update) {
  const kind = update?.sessionUpdate;
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id) return turn;
    const index = turn.items.findIndex(item => item.id === id);
    if (index < 0 ? turn.status !== 'running' : !isTool(turn.items[index])) return turn;
    return put(turn, index, toolPatch(turn.items[index], update));
  }
  if (turn.status !== 'running') return turn;
  if (chunks.has(kind)) return appendChunk(turn, update, chunks.get(kind));
  if (kind === 'plan' && Array.isArray(update.entries)) {
    const id = 'acp-plan:' + turn.id;
    return put(turn, turn.items.findIndex(item => item.id === id), { id, type: 'todo_list',
      items: update.entries.map(entry => ({ text: entry.content, completed: entry.status === 'completed' })) });
  }
  // Commands, mode, config, usage and session info have no timeline slot.
  // Notice and compaction capabilities are not advertised by this client.
  return turn;
}

// Background tool results can outlive their prompt. Never attach a known
// call to the next running prompt or guess between duplicate owners.
export function updateOwner(turns, prompt, update) {
  if (update?.sessionUpdate !== 'tool_call_update' && update?.sessionUpdate !== 'tool_call') return prompt;
  let owner;
  for (const turn of turns) {
    if (!turn.items.some(item => item.id === update.toolCallId && isTool(item))) continue;
    if (owner) return;
    owner = turn;
  }
  return owner ?? prompt;
}

export function provesInput(owner, input) {
  return !input.nativeTurnId && input.id !== owner.id && !!owner.additionalUserInputPositions?.some((position, i) =>
    position.itemId === input.id && owner.additionalUserInputs?.[i] === input.prompt);
}

function extendWebItem(web, native) {
  if (web.type === 'agent_message' || web.type === 'reasoning')
    return native.text.startsWith(web.text) ? { ...web, text: native.text } : web;

  if (native.status === 'in_progress' || (web.status !== 'in_progress' && web.status !== native.status)) return web;
  if (web.type === 'command_execution' && (!web.command || web.command === native.command)
    && (!native.aggregated_output || native.aggregated_output.startsWith(web.aggregated_output))) {
    return { ...web, status: native.status, aggregated_output: native.aggregated_output || web.aggregated_output };
  }
  if (web.type === 'mcp_tool_call' && web.server === native.server && web.tool === native.tool
    && (!web.result || JSON.stringify(web.result) === JSON.stringify(native.result))) {
    return { ...web, status: native.status, result: web.result ?? native.result };
  }
  return web;
}

function mergeLinkedItems(turn, nativeParts, sources) {
  const web = turn.items;
  const native = nativeParts.flatMap(part => part.items);
  if (!web.length) return { items: native };
  const indexes = new Map();
  for (const [index, item] of web.entries()) indexes.set(item.id, indexes.has(item.id) ? -1 : index);
  const sourceCounts = new Map();
  for (const item of native) {
    const id = sources.get(item);
    if (id) sourceCounts.set(id, (sourceCounts.get(id) ?? 0) + 1);
  }
  const merged = [...web];
  const projected = new Map();
  const insertions = Array.from({ length: web.length + 1 }, () => []);
  let pending = [], previous = -1;
  const addedIds = new Set();
  for (const item of native) {
    if (!sources.has(item)) continue;
    const source = sources.get(item);
    // ACP falls back to the web turn ID for chunks without a message ID.
    const id = source?.endsWith(':' + turn.id) && (item.type === 'agent_message' || item.type === 'reasoning')
      ? undefined : source;
    const index = indexes.get(id);
    if (index !== undefined) {
      if (index < 0 || web[index].type !== item.type || sourceCounts.get(id) !== 1) continue;
      const slot = index > previous ? index : web.length;
      insertions[slot] = insertions[slot].concat(pending);
      pending = [];
      previous = index;
      merged[index] = extendWebItem(web[index], item);
      projected.set(item, merged[index]);
    } else if (!indexes.has(item.id) && !addedIds.has(item.id)) {
      pending.push(item);
      addedIds.add(item.id);
      projected.set(item, item);
    }
  }
  const slot = previous < 0 ? web.length : previous + 1;
  insertions[slot] = insertions[slot].concat(pending);
  const items = insertions.flatMap((items, index) => index < merged.length ? [...items, merged[index]] : items);
  const userInputRequests = turn.userInputRequests?.map(request => {
    if (!request.beforeItemIndex) return request;
    const anchor = merged[request.beforeItemIndex - 1];
    const beforeItemIndex = items.indexOf(anchor) + 1;
    return beforeItemIndex ? { ...request, beforeItemIndex } : request;
  });
  if (!turn.additionalUserInputPositions?.length) return { items, userInputRequests };
  const itemIndexes = new Map(items.map((item, index) => [item, index]));
  const firstAfter = new Map();
  let next;
  for (const part of [...nativeParts].reverse()) {
    for (const nativeItem of [...part.items].reverse()) {
      const index = itemIndexes.get(projected.get(nativeItem));
      if (index !== undefined) next = index;
    }
    firstAfter.set(part.id, next);
  }
  const additionalUserInputPositions = turn.additionalUserInputPositions.map(position => {
    const { itemId, beforeItemIndex } = position;
    const successor = firstAfter.get(itemId);
    const index = Math.min(beforeItemIndex, web.length);
    // Live boundaries follow the last item already displayed. A calibrated
    // boundary also accounts for items recovered from the native continuation.
    return { ...position, beforeItemIndex: successor ?? (itemId && index < web.length
      ? itemIndexes.get(merged[index]) : index ? itemIndexes.get(merged[index - 1]) + 1 : 0) };
  });
  return { items, userInputRequests, additionalUserInputPositions };
}

/** Preserve ACP turns and their control state, while inserting native terminal turns. */
export function mergeClaudeHistory(saved, native, userRecordIds = new Set(), itemSources = new Map()) {
  const nativeById = new Map();
  for (const turn of native) nativeById.set(turn.id, nativeById.has(turn.id) ? null : turn);
  const linked = new Map(saved.filter(turn => turn.nativeTurnId).map(turn => [turn.nativeTurnId, turn]));
  const absorbed = new Set();
  const turns = native.map(turn => {
    const web = linked.get(turn.id);
    if (!web) return turn;
    const parts = [turn];
    for (const position of web.additionalUserInputPositions ?? []) {
      const part = nativeById.get(position.itemId);
      if (part && provesInput(web, part) && !linked.has(part.id) && !absorbed.has(part.id)) {
        parts.push(part);
        absorbed.add(part.id);
      }
    }
    return { ...web, ...mergeLinkedItems(web, parts, itemSources) };
  }).filter(turn => !absorbed.has(turn.id));
  // Never sort the transcript by wall time. Only compare independent runs
  // when there is no native identity for a saved prompt.
  const result = [];
  let cursor = 0;
  for (const turn of saved) {
    if (nativeById.has(turn.id) || nativeById.has(turn.nativeTurnId) || userRecordIds.has(turn.id)) continue;
    while (cursor < turns.length && Date.parse(turns[cursor].startedAt) <= Date.parse(turn.startedAt))
      result.push(turns[cursor++]);
    result.push(turn);
  }
  return result.concat(turns.slice(cursor));
}

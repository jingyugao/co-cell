import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function transcriptPath(configDirectory, cwd, sessionId) {
  if (!idPattern.test(sessionId)) throw new Error('原生会话 ID 无效');
  const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return join(configDirectory, 'projects', project, sessionId + '.jsonl');
}

async function readTranscript(path, project, cached, limit = Number.MAX_SAFE_INTEGER) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) throw new Error('原生会话历史不可读取或过大');
    const version = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    if (cached?.version === version) return cached;
    // Read only the size observed at open, even if Claude keeps appending.
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('原生会话历史读取期间已截断');
      offset += bytesRead;
    }
    return { version, value: project(bytes, info.mtime.toISOString()) };
  } finally { await file.close(); }
}

function* transcriptRecords(bytes, cwd, sessionId, allowPartial = false) {
  const lines = bytes.toString('utf8').split('\n');
  let verified = false;
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); }
    catch {
      if (allowPartial && index === lines.length - 1) break;
      throw new Error('原生会话历史格式无效');
    }
    if (record.sessionId && record.sessionId !== sessionId) throw new Error('原生会话 ID 不匹配');
    if (record.sessionId === sessionId) verified = true;
    yield record;
  }
  if (!verified) throw new Error('原生会话历史身份无法验证');
}

function contentParts(record) {
  const content = record.message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : undefined;
}
const validTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function createClaudeCompletionReader(configDirectory) {
  const cache = new Map();
  return async (cwd, sessionId) => {
    const path = transcriptPath(configDirectory, cwd, sessionId);
    const entry = await readTranscript(path, bytes => {
      let head;
      for (const record of transcriptRecords(bytes, cwd, sessionId, true)) {
        if (record.isMeta || record.isSidechain || !idPattern.test(record.uuid ?? '')) continue;
        if (record.type === 'assistant' || record.type === 'user') head = record;
      }
      if (head?.type === 'assistant' && head.sessionId === sessionId && head.message?.stop_reason === 'end_turn'
        && head.message.model !== '<synthetic>' && validTimestamp(head.timestamp)
        && contentParts(head)?.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())) return head.timestamp;
    }, cache.get(path), 64 * 1024 * 1024);
    cache.delete(path);
    cache.set(path, entry);
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return entry.value;
  };
}

/** Read a native Claude transcript without starting Claude or changing its files. */
export async function readClaudeNativeHistory(configDirectory, cwd, sessionId) {
  const { value } = await readTranscript(transcriptPath(configDirectory, cwd, sessionId),
    (bytes, modifiedAt) => importHistory(transcriptRecords(bytes, cwd, sessionId), modifiedAt));
  return value;
}

/** Inspect the latest conversational record and its ancestry for a writer handoff. */
export async function readClaudeConversationHead(configDirectory, cwd, sessionId, ancestor, { capture = false, baseline } = {}) {
  const { value } = await readTranscript(transcriptPath(configDirectory, cwd, sessionId), bytes => {
    const parents = new Map();
    const candidates = new Set();
    const digest = value => createHash('sha256').update(value).digest('hex');
    // A null baseline means the transcript did not exist before dispatch.
    const appended = baseline === null || (baseline && bytes.length > baseline.size
      && (!baseline.size || bytes[baseline.size - 1] === 10) && digest(bytes.subarray(0, baseline.size)) === baseline.digest);
    let headUuid, recordCount = 0;
    const records = !bytes.length && capture ? [] : transcriptRecords(bytes, cwd, sessionId);
    for (const record of records) {
      const index = recordCount++;
      if (record.isSidechain || !idPattern.test(record.uuid ?? '')) continue;
      if (appended && index >= (baseline?.recordCount ?? 0) && record.type === 'user' && !record.isMeta
        && record.turnOrigin !== 'task_notification'
        && contentParts(record)?.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim())) {
        if (!parents.has(record.uuid)) candidates.add(record.uuid);
        else candidates.add(undefined);
      }
      parents.set(record.uuid, record.parentUuid ?? record.logicalParentUuid);
      if (record.type === 'user' || record.type === 'assistant') headUuid = record.uuid;
    }
    if (!headUuid && !capture) throw new Error('无法确认 Claude 会话父链');
    const checkpoint = capture ? { size: bytes.length, digest: digest(bytes), recordCount } : undefined;
    if (!ancestor && !appended) return { headUuid, follows: true, checkpoint };
    const seen = new Set();
    let node = headUuid;
    while (node && parents.has(node) && !seen.has(node) && node !== ancestor) {
      seen.add(node);
      node = parents.get(node);
    }
    const follows = ancestor ? node === ancestor : !node;
    const [candidate] = candidates;
    const nativeTurnId = follows && candidates.size === 1 && seen.has(candidate) ? candidate : undefined;
    return { headUuid, follows, checkpoint, nativeTurnId };
  });
  return value;
}

function importHistory(records, modifiedAt, itemSources, itemRecords) {
  const turns = [];
  const tools = new Map();
  const parents = new Map();
  const localCommands = new Set(), metaRecords = new Set();
  const owners = new Map();
  let incomplete = false, recordIndex = 0;
  for (const record of records) {
    const recordId = record.uuid || `native-record-${recordIndex++}`;
    if (record.isSidechain || record.type === 'attachment' || (record.type === 'system' && record.subtype === 'compact_boundary')) incomplete = true;
    if (record.isMeta && record.uuid && contentParts(record)?.some(part => part?.type === 'text' && typeof part.text === 'string'
      && /^<local-command-caveat>[\s\S]*<\/local-command-caveat>$/i.test(part.text.trim()))) metaRecords.add(record.uuid);
    if (record.isSidechain) continue;
    const parent = record.parentUuid ?? record.logicalParentUuid;
    const owner = owners.get(parent);
    if (record.uuid) parents.set(record.uuid, parent);
    if (record.type === 'user' && record.turnOrigin === 'task_notification') {
      // Project completed notification branches separately using the Box reader.
      continue;
    }
    if (owner) owners.set(recordId, owner);
    if (record.isMeta || !['user', 'assistant'].includes(record.type)) continue;
    const content = contentParts(record);
    if (!content) continue;
    const stamp = validTimestamp(record.timestamp) ? record.timestamp : new Date(0).toISOString();
    let input;
    for (const [index, part] of content.entries()) {
      if (record.type === 'user' && part.type === 'text' && typeof part.text === 'string') {
        const text = part.text, trimmed = text.trim();
        // A command-shaped quote alone proves nothing. Require a complete
        // command pair linked to a metadata record; output must link to it.
        const command = /^<command-name>\/([^<]+)<\/command-name>\s*<command-message>([^<]+)<\/command-message>(?:\s*<command-args>[^<]*<\/command-args>)?$/i.exec(trimmed);
        if (command && command[1] === command[2] && metaRecords.has(record.parentUuid)) { localCommands.add(recordId); continue; }
        if (localCommands.has(record.parentUuid) && /^<local-command-(stdout|stderr)>[\s\S]*<\/local-command-\1>$/i.test(trimmed)) continue;
        if (!trimmed) continue;
        if (input) input.prompt += '\n' + text;
        else {
          input = { id: recordId, prompt: text, images: [], status: 'completed', items: [], startedAt: stamp, completedAt: stamp };
          owners.set(recordId, input);
          turns.push(input);
        }
      } else if (record.type === 'user' && part.type === 'tool_result') {
        const tool = tools.get(part.tool_use_id);
        if (tool && tool.owner === owner && descendsFrom(parents, parent, tool.recordId)) {
          const output = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
          const status = part.is_error ? 'failed' : 'completed';
          if (tool.result === undefined) tool.result = { status, output };
          else if (tool.result && (tool.result.status !== status || tool.result.output !== output)) tool.result = null;
        }
      } else if (record.type === 'user') {
        incomplete = true;
      } else if (record.type === 'assistant' && owner) {
        if ((part.type === 'text' || part.type === 'thinking') && typeof (part.text ?? part.thinking) === 'string') {
          const item = { id: recordId + '-' + index, type: part.type === 'text' ? 'agent_message' : 'reasoning', text: part.text ?? part.thinking };
          const messageId = record.message?.id;
          if (record.uuid) itemSources?.set(item, typeof messageId === 'string' && messageId
            ? (item.type === 'agent_message' ? 'agent_message_chunk:' : 'agent_thought_chunk:') + messageId : undefined);
          if (record.uuid) itemRecords?.set(item, record.uuid);
          owner.items.push(item);
        } else if (part.type === 'tool_use') {
          const nativeId = typeof part.id === 'string' && part.id ? part.id : undefined;
          const id = nativeId ?? recordId + '-' + index;
          const item = part.name === 'Bash'
            ? { id, type: 'command_execution', command: part.input?.command ?? '', aggregated_output: '', status: 'in_progress' }
            : { id, type: 'mcp_tool_call', server: 'claude', tool: part.name ?? 'tool', arguments: part.input ?? {}, status: 'in_progress' };
          if (nativeId) tools.set(nativeId, tools.has(nativeId) ? null : { item, owner, recordId: record.uuid });
          owner.items.push(item);
        } else if (!['text', 'thinking'].includes(part.type)) {
          owner.items.push({ id: recordId + '-' + index, type: 'agent_message', text: '[此历史内容暂不支持显示]' });
        }
        owner.completedAt = stamp;
      }
    }
  }
  for (const tool of tools.values()) {
    if (!tool?.recordId) continue;
    const { item, result, recordId } = tool;
    itemSources?.set(item, item.id);
    itemRecords?.set(item, recordId);
    if (!result) continue;
    if (item.type === 'command_execution') item.aggregated_output = result.output;
    else item.result = { content: [{ type: 'text', text: result.output }] };
    item.status = result.status;
  }
  if (incomplete && turns.length) turns[0].items.unshift({ id: 'native-history-incomplete', type: 'agent_message', text: '[部分附件、子会话或压缩历史暂不支持显示]' });
  return { turns, title: turns[0]?.prompt.slice(0, 100), updatedAt: modifiedAt };
}

function descendsFrom(parents, node, ancestor) {
  if (!ancestor) return false;
  const seen = new Set();
  while (node && !seen.has(node)) {
    if (node === ancestor) return true;
    seen.add(node);
    node = parents.get(node);
  }
  return false;
}

function notificationPrompt(content) {
  const header = content?.find(part => part?.type === 'text')?.text;
  if (typeof header !== 'string' || !header.startsWith('<task-notification>')) return '后台任务通知';
  const metadata = header.slice(0, 1024).split(/<(?:summary|result)>/, 1)[0];
  const task = /<task-id>([a-z0-9_-]{1,32})<\/task-id>/i.exec(metadata)?.[1];
  const status = /<status>(completed|failed|stopped|killed|cancelled|canceled)<\/status>/i.exec(metadata)?.[1]?.toLowerCase();
  const labels = { completed: '已完成', failed: '失败', stopped: '已停止', killed: '已终止', cancelled: '已取消', canceled: '已取消' };
  return ['后台任务通知', task, labels[status]].filter(Boolean).join(' · ');
}

function notificationFields(header) {
  const field = name => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(header)?.[1]?.trim() || undefined;
  return { id: field('task-id'), status: field('status'), outputFile: field('output-file'),
    summary: field('summary'), result: field('result') };
}

function launchedTask(record, tools) {
  const result = record.toolUseResult;
  for (const part of contentParts(record) ?? []) {
    if (part?.type !== 'tool_result' || part.is_error) continue;
    const tool = tools.get(part.tool_use_id);
    const header = typeof part.content === 'string' ? part.content :
      Array.isArray(part.content) ? part.content.find(value => value?.type === 'text')?.text : undefined;
    const output = typeof header === 'string' ? header.slice(0, 4096) : '';
    const agentId = tool && /^(?:\*\*Async agent\*\*|Async agent) launched successfully[.\s]/.test(output)
      ? /^agentId:\s*([a-z0-9_-]+)\b/im.exec(output)?.[1] : undefined;
    const id = result?.backgroundTaskId ?? (result?.isAsync === true ? result.agentId : agentId);
    if (id) return { id, description: result?.description ?? tool,
      outputFile: result?.outputFile ?? result?.output_file ?? /^output_file:[ \t]*(.+)$/m.exec(output)?.[1]?.trim() };
  }
}

/** Task metadata from the same verified transcript as conversation history. */
export function createClaudeTaskHistoryReader(configDirectory) {
  const cache = new Map();
  return async (cwd, sessionId) => {
    const path = transcriptPath(configDirectory, cwd, sessionId);
    const entry = await readTranscript(path, bytes => {
      const tasks = new Map(), tools = new Map();
      for (const record of transcriptRecords(bytes, cwd, sessionId, true)) {
        if (record.isSidechain || record.sessionId !== sessionId) continue;
        const event = record.type === 'system' ? record.subtype : record.type;
        let item;
        if (record.type === 'assistant') {
          for (const part of contentParts(record) ?? []) {
            if (part?.type !== 'tool_use' || !['Agent', 'Task', 'Bash'].includes(part.name) || typeof part.id !== 'string') continue;
            const description = part.input?.description;
            tools.set(part.id, typeof description === 'string' ? description.slice(0, 512) : part.name);
            if (tools.size > 500) tools.delete(tools.keys().next().value);
          }
        } else if (event === 'task_started' || event === 'task_progress' || event === 'task_notification') {
          item = { id: record.task_id ?? record.taskId, description: record.description, status: record.status,
            outputFile: record.output_file ?? record.outputFile, summary: record.summary, sessionId: record.task_session_id ?? record.taskSessionId };
        } else if (record.type === 'user' && record.turnOrigin === 'task_notification') {
          const header = contentParts(record)?.find(part => part?.type === 'text')?.text;
          if (typeof header === 'string' && header.startsWith('<task-notification>')) item = notificationFields(header);
        } else if (record.type === 'user') item = launchedTask(record, tools);
        if (typeof item?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(item.id)) continue;
        const task = tasks.get(item.id) ?? { id: item.id, sessionId, cwd };
        const terminal = event === 'task_notification' || record.turnOrigin === 'task_notification';
        if (validTimestamp(record.timestamp)) {
          if (event === 'task_started' && task.status && !['running', 'waiting'].includes(task.status)) {
            delete task.startedAt;
            delete task.status;
            delete task.summary;
          }
          if (!terminal && !task.startedAt) task.startedAt = record.timestamp;
          task.lastActivityAt = record.timestamp;
        }
        if (typeof item.description === 'string') task.description = item.description.slice(0, 512);
        if (typeof item.status === 'string') task.status = item.status;
        if (typeof (item.summary ?? item.result) === 'string') task.summary = (item.summary ?? item.result).slice(0, 512);
        if (idPattern.test(item.sessionId ?? '')) task.childSessionId = item.sessionId;
        if (typeof record.cwd === 'string' && isAbsolute(record.cwd)) task.cwd = record.cwd;
        if (typeof item.outputFile === 'string' && item.outputFile.length <= 4096) {
          task.outputFile = item.outputFile;
          task.outputCwd = task.cwd;
        }
        tasks.delete(task.id);
        tasks.set(task.id, task);
        if (tasks.size > 100) tasks.delete(tasks.keys().next().value);
      }
      return [...tasks.values()];
    }, cache.get(path), 64 * 1024 * 1024);
    cache.delete(path);
    cache.set(path, entry);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    return entry.value;
  };
}

function projectNotifications(records) {
  const nodes = new Map();
  const inputs = [];
  for (const record of records) {
    if (record.isSidechain || !idPattern.test(record.uuid ?? '')) continue;
    const content = contentParts(record);
    const notification = record.type === 'user' && record.turnOrigin === 'task_notification';
    const input = record.type === 'user' && (notification || content?.some(part => part && part.type !== 'tool_result'));
    const assistant = record.type === 'assistant';
    const node = { id: record.uuid, parent: record.parentUuid ?? record.logicalParentUuid, input, content,
      timestamp: record.timestamp, messageId: assistant ? record.message?.id : undefined,
      text: assistant ? content?.filter(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()).map(part => part.text) : undefined,
      terminal: assistant && record.message?.stop_reason === 'end_turn',
      prompt: notification && validTimestamp(record.timestamp) ? notificationPrompt(content) : undefined };
    nodes.set(node.id, node);
    if (node.prompt) inputs.push(node);
  }
  // A new user input is a boundary. Follow native parents, including tool results.
  const owners = new Map(), endings = new Map();
  for (const node of nodes.values()) {
    let current = node;
    const path = new Set();
    while (current && !current.input && !owners.has(current.id) && !path.has(current.id)) {
      path.add(current.id); current = nodes.get(current.parent);
    }
    const owner = current?.input ? current : owners.get(current?.id);
    for (const id of path) owners.set(id, owner);
    if (owner?.prompt) {
      const previous = endings.get(owner);
      if (!previous?.terminal || node.terminal) endings.set(owner, node);
    }
  }
  const turns = [];
  for (const input of inputs) {
    const end = endings.get(input), branch = [];
    for (let node = end; node && node !== input; node = nodes.get(node.parent)) branch.push(node);
    branch.reverse();
    const messages = new Map();
    for (const { id, messageId, text } of branch) {
      if (!text?.length) continue;
      const key = typeof messageId === 'string' && messageId ? 'agent_message_chunk:' + messageId : 'native-notification:' + id;
      if (!messages.has(key)) messages.set(key, new Set());
      for (const part of text) messages.get(key).add(part);
    }
    const header = input.content?.find(part => part?.type === 'text')?.text ?? '';
    const { summary, result, outputFile } = notificationFields(header);
    const reports = [];
    for (const node of branch) for (const part of node.content ?? []) {
      if (part?.type === 'tool_result') {
        const text = typeof part.content === 'string' ? part.content : part.content?.filter(p => p?.type === 'text').map(p => p.text).join('\n');
        if (text && !reports.includes(text)) reports.push(text);
      }
    }
    turns.push({ id: input.id, turnOrigin: 'task_notification', prompt: input.prompt, images: [], status: 'completed',
      taskNotification: { reporting: end?.terminal ? 'completed' : 'incomplete', summary, result, report: reports.join('\n\n') || undefined },
      outputFile,
      items: [...messages].map(([id, parts]) => ({ id, type: 'agent_message', text: [...parts].join('\n\n') })),
      startedAt: input.timestamp, ...(end?.terminal && validTimestamp(end.timestamp) ? { completedAt: end.timestamp } : {}) });
  }
  return turns.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

// A notification can arrive before Claude reads its output. Recheck that file
// independently of transcript caching so its eventual contents update the SSE.
function createNotificationHydrator() {
  const cache = new Map();
  return async (cwd, notifications) => Promise.all(notifications.map(async ({ outputFile, ...turn }) => {
    if (!outputFile) return turn;
    const path = isAbsolute(outputFile) ? outputFile : resolve(cwd, outputFile);
    try {
      const entry = await readTranscript(path, bytes => bytes.toString('utf8'), cache.get(path));
      cache.delete(path); cache.set(path, entry);
      if (cache.size > 16) cache.delete(cache.keys().next().value);
      const report = turn.taskNotification.report;
      if (entry.value && entry.value !== report) turn.taskNotification = { ...turn.taskNotification,
        report: [report, entry.value].filter(Boolean).join('\n\n') };
    } catch { /* The output can be absent, inaccessible, or removed. */ }
    return turn;
  }));
}

/** Cache the projection by file identity and change time, never the raw transcript. */
export function createClaudeNotificationReader(configDirectory) {
  const cache = new Map();
  const pending = new Map();
  const hydrate = createNotificationHydrator();
  return async (cwd, sessionId) => {
    const path = transcriptPath(configDirectory, cwd, sessionId);
    const key = JSON.stringify([cwd, sessionId]);
    if (!pending.has(key)) {
      pending.set(key, readTranscript(path,
        bytes => projectNotifications(transcriptRecords(bytes, cwd, sessionId, true)), cache.get(key))
        .then(async entry => {
          cache.delete(key);
          cache.set(key, entry);
          if (cache.size > 16) cache.delete(cache.keys().next().value);
          return hydrate(cwd, entry.value);
        })
        .finally(() => pending.delete(key)));
    }
    return pending.get(key);
  };
}

/** Cache a full local projection using the same file-identity checks as notifications. */
export function createClaudeHistoryReader(configDirectory) {
  const cache = new Map(), pending = new Map();
  const hydrate = createNotificationHydrator();
  return async (cwd, sessionId) => {
    const key = JSON.stringify([cwd, sessionId]);
    if (!pending.has(key)) pending.set(key, readTranscript(transcriptPath(configDirectory, cwd, sessionId), (bytes, modifiedAt) => {
      const records = [...transcriptRecords(bytes, cwd, sessionId, true)];
      const itemSources = new Map(), itemRecords = new Map();
      const history = importHistory(records, modifiedAt, itemSources, itemRecords);
      const notifications = projectNotifications(records);
      const userRecordIds = new Set(records.filter(record => record.type === 'user' && record.uuid).map(record => record.uuid));
      return { ...history, notifications, userRecordIds, itemSources, itemRecords, records: conversationLinks(records) };
    }, cache.get(key)).then(async entry => {
      cache.delete(key); cache.set(key, entry);
      if (cache.size > 16) cache.delete(cache.keys().next().value);
      return { ...entry.value, notifications: await hydrate(cwd, entry.value.notifications) };
    }).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}

function conversationLinks(records) {
  const links = new Map(), children = new Map();
  for (const record of records) {
    const { uuid, parentUuid } = record;
    if (!idPattern.test(uuid ?? '') || record.isSidechain || record.turnOrigin === 'task_notification'
      || !['user', 'assistant', 'attachment', 'system'].includes(record.type)) continue;
    const content = record.type === 'user' && !record.isMeta ? contentParts(record) : undefined;
    const textInput = content?.length && content.every(part => part?.type === 'text' && typeof part.text === 'string');
    links.set(uuid, links.has(uuid) ? null : { parentUuid, textInput });
    children.set(parentUuid, (children.get(parentUuid) ?? 0) + 1);
  }
  for (const [uuid, link] of links) if (link) link.children = children.get(uuid) ?? 0;
  return links;
}

/** Use native identities on both sides to establish which user records belong to an ACP Turn. */
export function claudeSteerCorrections(saved, history, submissions = []) {
  if (!saved.some(turn => turn.additionalUserInputs?.length)) return [];
  const unresolved = submissions.filter(submission => submission.status === 'sending' || submission.status === 'unknown');
  const nativeTurns = new Map(), matches = new Map(), webCounts = new Map(), claimed = new Map();
  for (const turn of saved) {
    for (const item of turn.items) webCounts.set(item.id, (webCounts.get(item.id) ?? 0) + 1);
    for (const id of [turn.nativeTurnId, ...(turn.additionalUserInputPositions?.map(position => position.itemId) ?? [])]) {
      if (id) claimed.set(id, claimed.has(id) ? null : turn.id);
    }
  }
  for (const turn of history.turns) {
    nativeTurns.set(turn.id, turn);
    for (const item of turn.items) {
      const source = history.itemSources.get(item);
      if (source) matches.set(source, matches.has(source) ? null : { item, turnId: turn.id, record: history.itemRecords.get(item) });
    }
  }
  return saved.flatMap(web => {
    const inputs = web.additionalUserInputs;
    if (!inputs?.length) return [];
    // A matching user record may belong to an injection whose acknowledgment is missing.
    if (unresolved.some(submission => submission.turnId === web.id && inputs.some((prompt, index) =>
      prompt === submission.prompt && !web.additionalUserInputPositions?.[index]?.itemId))) return [];
    const anchors = web.items.flatMap((item, index) => {
      const native = matches.get(item.id);
      return native?.record && webCounts.get(item.id) === 1 && native.item.type === item.type
        && item.id !== `agent_message_chunk:${web.id}` && item.id !== `agent_thought_chunk:${web.id}`
        ? [{ ...native, index }] : [];
    });
    if (!anchors.length) return [];
    const root = web.nativeTurnId ?? anchors[0].turnId;
    if (nativeTurns.get(root)?.prompt !== web.prompt || (claimed.has(root) && claimed.get(root) !== web.id)) return [];

    // Read only the single parent chain inside the Turn. A missing/duplicated
    // UUID, sibling branch, or activity beyond the final ACP anchor gives no placement evidence.
    const path = [], seen = new Set();
    for (let node = anchors.at(-1).record; node !== root;) {
      const link = history.records.get(node);
      if (!link || seen.has(node) || history.records.get(link.parentUuid)?.children !== 1) return [];
      seen.add(node); path.push(node); node = link.parentUuid;
    }
    if (!history.records.get(root)) return [];
    const order = new Map(path.reverse().map((uuid, index) => [uuid, index]));
    const anchorIndexes = anchors.map(anchor => order.get(anchor.record));
    if (anchorIndexes.some((index, i) => index === undefined || (i > 0 && index < anchorIndexes[i - 1]))) return [];
    const users = path.filter(uuid => nativeTurns.has(uuid));
    // The entire ordered set of user records must be accounted for by accepted
    // steers. Text validates this correspondence but does not select a record.
    if (users.length !== inputs.length) return [];
    const positions = [];
    let next = 0;
    for (const [index, uuid] of users.entries()) {
      const existing = web.additionalUserInputPositions?.[index];
      if (!history.records.get(uuid)?.textInput || nativeTurns.get(uuid).prompt !== inputs[index] || (existing?.itemId && existing.itemId !== uuid)
        || (claimed.has(uuid) && claimed.get(uuid) !== web.id)) return [];
      const position = order.get(uuid);
      if (!web.nativeTurnId && position <= anchorIndexes[0]) return [];
      while (anchorIndexes[next] <= position) next++;
      positions.push({ beforeItemIndex: anchors[next].index, itemId: uuid });
    }
    if (web.nativeTurnId === root && positions.every((position, index) => {
      const previous = web.additionalUserInputPositions?.[index];
      return previous?.itemId === position.itemId && previous.beforeItemIndex === position.beforeItemIndex;
    })) return [];
    return [{ web, nativeTurnId: root, positions }];
  });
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
  if (!turn.additionalUserInputPositions?.length) return { items };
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
  return { items, additionalUserInputPositions };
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
    for (const [index, position] of (web.additionalUserInputPositions ?? []).entries()) {
      const part = nativeById.get(position.itemId);
      if (part && part.prompt === web.additionalUserInputs?.[index] && !linked.has(part.id) && !absorbed.has(part.id)) {
        parts.push(part);
        absorbed.add(part.id);
      }
    }
    return { ...web, ...mergeLinkedItems(web, parts, itemSources) };
  }).filter(turn => !absorbed.has(turn.id));
  for (const turn of saved) {
    if (!nativeById.has(turn.id) && !nativeById.has(turn.nativeTurnId) && !userRecordIds.has(turn.id)) turns.push(turn);
  }
  return turns.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

export function unmappedClaudeNotifications(turns, notifications) {
  if (!notifications.length) return [];
  const turnIds = new Set(turns.map(turn => turn.id));
  const messageIds = new Set(turns.flatMap(turn => turn.items.filter(item => item.type === 'agent_message')
    .map(item => item.id.replace(/^agent_message_chunk:/, ''))));
  return notifications.flatMap(turn => {
    if (turnIds.has(turn.id)) return [];
    turnIds.add(turn.id);
    const items = turn.items.filter(item => {
      const id = item.id.replace(/^agent_message_chunk:/, '');
      if (messageIds.has(id)) return false;
      messageIds.add(id);
      return true;
    });
    return [{ ...turn, items }];
  });
}

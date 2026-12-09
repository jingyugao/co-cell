import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxBytes = 64 * 1024 * 1024;

function transcriptPath(configDirectory, cwd, sessionId) {
  if (!idPattern.test(sessionId)) throw new Error('原生会话 ID 无效');
  const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return join(configDirectory, 'projects', project, sessionId + '.jsonl');
}

async function readTranscript(path, project, cached) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.size > BigInt(maxBytes)) throw new Error('原生会话历史不可读取或过大');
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
    if (record.cwd && record.sessionId === sessionId) {
      if (record.cwd !== cwd) throw new Error('原生会话不属于此工作目录');
      verified = true;
    }
    yield record;
  }
  if (!verified) throw new Error('原生会话历史与工作目录无法验证');
}

function contentParts(record) {
  const content = record.message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : undefined;
}
const validTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

/** Read a native Claude transcript without starting Claude or changing its files. */
export async function readClaudeNativeHistory(configDirectory, cwd, sessionId) {
  const { value } = await readTranscript(transcriptPath(configDirectory, cwd, sessionId),
    (bytes, modifiedAt) => importHistory(transcriptRecords(bytes, cwd, sessionId), modifiedAt));
  return value;
}

/** Inspect the latest conversational record and its ancestry for a writer handoff. */
export async function readClaudeConversationHead(configDirectory, cwd, sessionId, ancestor) {
  const { value } = await readTranscript(transcriptPath(configDirectory, cwd, sessionId), bytes => {
    const parents = new Map();
    let headUuid;
    for (const record of transcriptRecords(bytes, cwd, sessionId)) {
      if (record.isSidechain || !idPattern.test(record.uuid ?? '')) continue;
      parents.set(record.uuid, record.parentUuid ?? record.logicalParentUuid);
      if (record.type === 'user' || record.type === 'assistant') headUuid = record.uuid;
    }
    if (!headUuid) throw new Error('无法确认 Claude 会话父链');
    if (!ancestor) return { headUuid, follows: true };
    const seen = new Set();
    for (let node = headUuid; node && !seen.has(node); node = parents.get(node)) {
      if (node === ancestor) return { headUuid, follows: true };
      seen.add(node);
    }
    return { headUuid, follows: false };
  });
  return value;
}

function importHistory(records, modifiedAt) {
  const turns = [];
  const tools = new Map();
  let current, incomplete = false, recordIndex = 0;
  for (const record of records) {
    const recordId = record.uuid || `native-record-${recordIndex++}`;
    if (record.isSidechain || record.type === 'attachment' || (record.type === 'system' && record.subtype === 'compact_boundary')) incomplete = true;
    if (record.isSidechain || record.isMeta || !['user', 'assistant'].includes(record.type)) continue;
    if (record.type === 'user' && record.turnOrigin === 'task_notification') {
      // Project completed notification branches separately using the Box reader.
      current = undefined;
      continue;
    }
    const content = contentParts(record);
    if (!content) continue;
    const stamp = validTimestamp(record.timestamp) ? record.timestamp : new Date(0).toISOString();
    let input;
    for (const [index, part] of content.entries()) {
      if (record.type === 'user' && part.type === 'text' && typeof part.text === 'string') {
        const text = part.text.replace(/<(local-command-caveat|local-command-stdout|command-name|command-message|command-args|system-reminder|ide_opened_file|ide_selection)\b[^>]*>[\s\S]*?<\/\1>/gi, '').trim();
        if (!text || /^<task-notification\b/i.test(text)) continue;
        if (input) input.prompt += '\n' + text;
        else {
          current = input = { id: recordId, prompt: text, images: [], status: 'completed', items: [], startedAt: stamp, completedAt: stamp };
          turns.push(current);
        }
      } else if (record.type === 'user' && part.type === 'tool_result') {
        const item = tools.get(part.tool_use_id);
        if (item) {
          const output = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
          if (item.type === 'command_execution') item.aggregated_output = output;
          else item.result = { content: [{ type: 'text', text: output }] };
          item.status = part.is_error ? 'failed' : 'completed';
        }
      } else if (record.type === 'user') {
        incomplete = true;
      } else if (record.type === 'assistant' && current) {
        if ((part.type === 'text' || part.type === 'thinking') && typeof (part.text ?? part.thinking) === 'string') {
          current.items.push({ id: recordId + '-' + index, type: part.type === 'text' ? 'agent_message' : 'reasoning', text: part.text ?? part.thinking });
        } else if (part.type === 'tool_use') {
          const id = typeof part.id === 'string' ? part.id : recordId + '-' + index;
          const item = part.name === 'Bash'
            ? { id, type: 'command_execution', command: part.input?.command ?? '', aggregated_output: '', status: 'in_progress' }
            : { id, type: 'mcp_tool_call', server: 'claude', tool: part.name ?? 'tool', arguments: part.input ?? {}, status: 'in_progress' };
          tools.set(id, item); current.items.push(item);
        } else if (!['text', 'thinking'].includes(part.type)) {
          current.items.push({ id: recordId + '-' + index, type: 'agent_message', text: '[此历史内容暂不支持显示]' });
        }
        current.completedAt = stamp;
      }
    }
  }
  if (!turns.length) throw new Error('原生会话历史与工作目录无法验证');
  if (incomplete) turns[0].items.unshift({ id: 'native-history-incomplete', type: 'agent_message', text: '[部分附件、子会话或压缩历史暂不支持显示]' });
  return { turns, title: turns[0].prompt.slice(0, 100), updatedAt: modifiedAt };
}

function notificationPrompt(content) {
  const header = content?.find(part => part?.type === 'text')?.text;
  if (typeof header !== 'string' || !header.startsWith('<task-notification>')) return '后台任务通知';
  const metadata = header.slice(0, 1024).split(/<(?:summary|result)>/, 1)[0];
  const task = /<task-id>([a-z0-9_-]{1,32})<\/task-id>/i.exec(metadata)?.[1];
  const status = /<status>(completed|failed|stopped|killed)<\/status>/.exec(metadata)?.[1];
  const labels = { completed: '已完成', failed: '失败', stopped: '已停止', killed: '已终止' };
  return ['后台任务通知', task, labels[status]].filter(Boolean).join(' · ');
}

function completedNotifications(records) {
  const nodes = new Map();
  const terminal = [];
  for (const record of records) {
    if (record.isSidechain || !idPattern.test(record.uuid ?? '')) continue;
    const content = contentParts(record);
    const notification = record.type === 'user' && record.turnOrigin === 'task_notification';
    const input = record.type === 'user' && (notification || content?.some(part => part && part.type !== 'tool_result'));
    const assistant = record.type === 'assistant';
    const node = { id: record.uuid, parent: record.parentUuid, input,
      timestamp: record.timestamp, messageId: assistant ? record.message?.id : undefined,
      text: assistant ? content?.filter(part => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()).map(part => part.text) : undefined,
      prompt: notification && validTimestamp(record.timestamp) ? notificationPrompt(content) : undefined };
    nodes.set(node.id, node);
    if (assistant && record.message?.stop_reason === 'end_turn' && validTimestamp(node.timestamp)) terminal.push(node);
  }
  // Resolve ownership through tool results and attachments. A new user input ends
  // the search, even when its parent belongs to a previous notification.
  const owners = new Map();
  const endings = new Map();
  for (const end of terminal) {
    const path = new Set();
    let node = end;
    while (node && !node.input && !owners.has(node.id) && !path.has(node.id)) {
      path.add(node.id);
      node = nodes.get(node.parent);
    }
    const owner = node?.input ? node : owners.get(node?.id);
    for (const id of path) owners.set(id, owner);
    if (owner?.prompt) endings.set(owner, end);
  }
  const turns = [];
  for (const [input, end] of endings) {
    const replies = [];
    // Only project the branch that reached end_turn.
    for (let node = end; node !== input; node = nodes.get(node.parent)) {
      if (typeof node.messageId === 'string' && node.messageId && node.text?.length) replies.push(node);
    }
    const messages = new Map();
    for (const { messageId, text } of replies.reverse()) {
      if (!messages.has(messageId)) messages.set(messageId, new Set());
      for (const part of text) messages.get(messageId).add(part);
    }
    if (!messages.size) continue;
    turns.push({ id: input.id, turnOrigin: 'task_notification', prompt: input.prompt, images: [], status: 'completed',
      items: [...messages].map(([id, parts]) => ({ id: 'agent_message_chunk:' + id, type: 'agent_message', text: [...parts].join('\n\n') })),
      startedAt: input.timestamp, completedAt: end.timestamp });
  }
  return turns.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/** Cache the projection by file identity and change time, never the raw transcript. */
export function createClaudeNotificationReader(configDirectory) {
  const cache = new Map();
  const pending = new Map();
  return async (cwd, sessionId) => {
    const path = transcriptPath(configDirectory, cwd, sessionId);
    const key = JSON.stringify([cwd, sessionId]);
    if (!pending.has(key)) {
      pending.set(key, readTranscript(path,
        bytes => completedNotifications(transcriptRecords(bytes, cwd, sessionId, true)), cache.get(key))
        .then(entry => {
          cache.delete(key);
          cache.set(key, entry);
          if (cache.size > 16) cache.delete(cache.keys().next().value);
          return entry.value;
        })
        .finally(() => pending.delete(key)));
    }
    return pending.get(key);
  };
}

/** Cache a full local projection using the same file-identity checks as notifications. */
export function createClaudeHistoryReader(configDirectory) {
  const cache = new Map(), pending = new Map();
  return async (cwd, sessionId) => {
    const key = JSON.stringify([cwd, sessionId]);
    if (!pending.has(key)) pending.set(key, readTranscript(transcriptPath(configDirectory, cwd, sessionId), (bytes, modifiedAt) => {
      const records = [...transcriptRecords(bytes, cwd, sessionId, true)];
      const history = importHistory(records, modifiedAt);
      const notifications = completedNotifications(records);
      const userRecordIds = new Set(records.filter(record => record.type === 'user' && record.uuid).map(record => record.uuid));
      return { ...history, notifications, userRecordIds };
    }, cache.get(key)).then(entry => {
      cache.delete(key); cache.set(key, entry);
      if (cache.size > 16) cache.delete(cache.keys().next().value);
      return entry.value;
    }).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}

/** Preserve ACP turns and their control state, while inserting native terminal turns. */
export function mergeClaudeHistory(saved, native, userRecordIds = new Set()) {
  const used = new Set(), matches = new Map();
  const nativeIds = new Map(native.map((turn, index) => [turn.id, index]));
  for (const [index, turn] of saved.entries()) {
    const nativeIndex = nativeIds.get(turn.id);
    if (nativeIndex !== undefined && !matches.has(nativeIndex)) { matches.set(nativeIndex, index); used.add(index); }
  }
  for (const [index, turn] of saved.entries()) {
    if (used.has(index) || userRecordIds.has(turn.id)) continue;
    const candidates = native.flatMap((item, i) => {
      const distance = Math.abs(Date.parse(item.startedAt) - Date.parse(turn.startedAt));
      return !matches.has(i) && item.prompt === turn.prompt && distance < 60000 ? [{ i, distance }] : [];
    }).sort((a, b) => a.distance - b.distance);
    // A tie cannot establish which native message belongs to the ACP turn.
    if (candidates.length && candidates[0].distance !== candidates[1]?.distance) {
      matches.set(candidates[0].i, index); used.add(index);
    }
  }
  const turns = native.map((turn, index) => {
    const match = matches.get(index);
    // Imported turns are native projections and must reflect subsequent replies.
    return match === undefined || saved[match].id === turn.id ? turn : saved[match];
  });
  for (const [index, turn] of saved.entries()) if (!used.has(index) && !userRecordIds.has(turn.id)
    && !/^\s*<(?:local-command-|command-name|command-message|command-args)\b/i.test(turn.prompt)) turns.push(turn);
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
    return items.length ? [{ ...turn, items }] : [];
  });
}

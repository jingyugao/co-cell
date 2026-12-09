import { posix } from 'node:path';
import { z } from 'zod';
import { AppServerRpcError, type CodexAppServerClient } from '../../packages/agentcore/src/index.mjs';
import type { SubagentConversation, Turn } from '../../protocol/types.js';
import { abortable } from '../../util/abortable.js';
import { parseNativeHistory } from './native-history.mjs';

export const MAX_CODEX_EXEC_HISTORY_BYTES = 64 * 1024 * 1024;
const MAX_RECORDS = 1024;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const id = z.string().regex(uuid);
const timestamp = z.iso.datetime({ offset: true });

function absolutePath(path: unknown): path is string {
  return typeof path === 'string' && posix.isAbsolute(path) && Buffer.byteLength(path) <= 4096
    && !/[\x00-\x1f\x7f]/.test(path) && posix.normalize(path) === path;
}

const association = z.object({
  version: z.literal(1),
  claudeSessionId: id,
  codexSessionId: id,
  transcriptPath: z.string().endsWith('.jsonl').refine(absolutePath),
  startedAt: timestamp,
  lastTurnId: id.optional(),
  endedAt: timestamp.optional(),
});
type Association = z.infer<typeof association>;
type Entry = { fileName: string; isFile: boolean; isDirectory: boolean };
type Metadata = { isFile: boolean; isDirectory: boolean; isSymlink: boolean };

function parseRecord(bytes: Buffer, fileName: string, parent: string) {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { return; }
  const record = association.safeParse(value);
  if (record.success && record.data.claudeSessionId === parent && fileName === record.data.codexSessionId + '.json')
    return record.data;
}

// The subagent panel renders items. Give each native user input a visible role
// and keep subsequent inputs and compactions at their original transcript boundaries.
function externalTurn(turn: Turn, endedAt?: number): Turn {
  const { items: nativeItems, additionalUserInputs = [], additionalUserInputPositions, compactions, ...rest } = turn;
  const items: Turn['items'] = [];
  const user = (text: string, index: number) => items.push({
    id: `codex-exec-input-${turn.id}-${index}`, type: 'agent_message', text: `用户：\n\n${text}`,
  });
  if (turn.prompt) user(turn.prompt, 0);
  const itemIndexes: number[] = [];
  let next = 0;
  for (let index = 0; index <= nativeItems.length; index++) {
    while (next < additionalUserInputs.length && (additionalUserInputPositions?.[next]?.beforeItemIndex ?? nativeItems.length) === index) {
      user(additionalUserInputs[next], next + 1);
      next++;
    }
    if (compactions) itemIndexes[index] = items.length;
    if (index < nativeItems.length) items.push(nativeItems[index]);
  }
  // SessionEnd confirms the process exited, but carries no turn outcome. A
  // later exec resume reuses the record and can have a new, still-running turn.
  const status = turn.status === 'running' && endedAt !== undefined && Date.parse(turn.startedAt) <= endedAt ? 'unknown' : turn.status;
  return { ...rest, items, status, ...(compactions ? { compactions: compactions.map(boundary => ({
    ...boundary, beforeItemIndex: itemIndexes[boundary.beforeItemIndex],
  })) } : {}) };
}

function readTranscript(bytes: Buffer, record: Association): SubagentConversation | undefined {
  const end = bytes.lastIndexOf(10);
  if (end < 0) return;
  try {
    const header = JSON.parse(bytes.toString('utf8', 0, bytes.indexOf(10)));
    if (header?.type !== 'session_meta' || header.payload?.id !== record.codexSessionId) return;
    const endedAt = record.endedAt ? Date.parse(record.endedAt) : undefined;
    const turns = parseNativeHistory(bytes.toString('utf8', 0, end + 1)).map(turn => externalTurn(turn, endedAt));
    return { threadId: record.codexSessionId, parentThreadId: record.claudeSessionId, depth: 1,
      path: record.codexSessionId, nickname: 'Codex exec', startedAt: record.startedAt, turns };
  } catch { return; } // A corrupt rollout does not hide the other linked conversations.
}

export async function readCodexExecLinks(client: CodexAppServerClient, workspace: string, claudeSessionId: string,
  signal?: AbortSignal): Promise<SubagentConversation[]> {
  const timeout = AbortSignal.timeout(30_000);
  const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout;
  waiting.throwIfAborted();
  if (!absolutePath(workspace) || !uuid.test(claudeSessionId)) return [];

  async function request<T>(method: 'fs/readDirectory' | 'fs/getMetadata' | 'fs/readFile', path: string): Promise<T | undefined> {
    waiting.throwIfAborted();
    try { return await abortable(client.request<T>(method, { path }), waiting); }
    catch (error) {
      waiting.throwIfAborted();
      // Files can disappear between listing and reading, and older Boxes have no registry.
      if (error instanceof AppServerRpcError && /\bENOENT\b|no such file or directory/i.test(error.rpc.message)) return;
      throw error;
    }
  }
  async function regular(path: string, kind: 'isDirectory' | 'isFile') {
    // readDirectory reports the target type of a symlink. getMetadata identifies the link itself.
    const metadata = await request<Metadata>('fs/getMetadata', path);
    return metadata?.isSymlink === false && metadata[kind] === true;
  }
  async function readFile(path: string) {
    if (!await regular(path, 'isFile')) return;
    const result = await request<{ dataBase64: string }>('fs/readFile', path);
    const data = result?.dataBase64;
    if (typeof data !== 'string' || data.length > 4 * Math.ceil(MAX_CODEX_EXEC_HISTORY_BYTES / 3)
      || Buffer.byteLength(data, 'base64') > MAX_CODEX_EXEC_HISTORY_BYTES) return;
    return Buffer.from(data, 'base64');
  }

  const cocell = posix.join(workspace, '.cocell');
  const registry = posix.join(cocell, 'codex-exec-links');
  for (const dir of [posix.dirname(cocell), cocell, registry]) {
    if (!await regular(dir, 'isDirectory')) return [];
  }
  const listing = await request<{ entries: Entry[] }>('fs/readDirectory', registry);
  if (listing === undefined) return [];
  if (!Array.isArray(listing?.entries)) throw new Error('App Server returned an invalid directory listing');
  const names = new Set<string>();
  for (const entry of listing.entries) {
    if (entry?.isFile !== true || entry.isDirectory !== false || typeof entry.fileName !== 'string'
      || !entry.fileName.endsWith('.json') || !uuid.test(entry.fileName.slice(0, -5))) continue;
    names.add(entry.fileName);
    if (names.size > MAX_RECORDS) throw new Error(`Codex 关联记录超过 ${MAX_RECORDS} 条读取限制`);
  }
  const result: SubagentConversation[] = [];
  for (const name of names) {
    const bytes = await readFile(posix.join(registry, name));
    const record = bytes && parseRecord(bytes, name, claudeSessionId);
    if (!record) continue;
    const transcript = await readFile(record.transcriptPath);
    const conversation = transcript && readTranscript(transcript, record);
    if (conversation) result.push(conversation);
  }
  return result.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.threadId.localeCompare(b.threadId));
}

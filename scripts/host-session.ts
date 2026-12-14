import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import type { ProjectSummary, Session, SessionTurnPage, SubmitTurnResponse } from '../protocol/types.js';

export const sessionHelp = `cocell session run PROJECT_ID --engine codex|claude-code (--message TEXT | --stdin)
cocell session result SESSION_ID --turn-id ID
选项：--server URL --timeout-ms N（默认 120000，最多 300000）--json
使用 COCELL_SERVER_URL 和 operator COCELL_ACCESS_TOKEN。在已登记的 Host 或集中运行的 Sandbox 项目中新建独立会话。
标准输出仅含回复或 JSON，标识输出到 stderr。超时不停止任务，请用 result 查询，勿重复 run。`;

type Request = (path: string, body?: unknown) => Promise<unknown>;

async function readPrompt() {
  if (process.stdin.isTTY) throw new Error('--stdin 需要管道或文件输入');
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    text += chunk;
    if (text.length > 200_000) throw new Error('消息过长');
  }
  return text;
}

async function readTurn(request: Request, id: string, turnId: string) {
  const path = '/api/sessions/' + id;
  const session = await request(path) as Session;
  if (session.id !== id || !['local', 'sandbox'].includes(session.settings.executionMode ?? '')) throw new Error('会话不匹配');
  if (session.historyError) throw new Error(session.historyError);
  let page: SessionTurnPage = { turns: session.turns, nextCursor: session.historyNextCursor ?? null };
  const seen = new Set<string>();
  while (true) {
    const turn = page.turns.find(t => t.id === turnId || t.nativeTurnId === turnId);
    if (turn || !page.nextCursor) return turn;
    if (seen.has(page.nextCursor)) throw new Error('会话历史分页重复');
    seen.add(page.nextCursor);
    page = await request(path + '/turns?cursor=' + encodeURIComponent(page.nextCursor)) as SessionTurnPage;
  }
}

export async function runSession(args: string[], connect: (server: string | undefined, signal: AbortSignal) => Request) {
  const { values, positionals: [action, id, ...extra] } = parseArgs({ args, allowPositionals: true, options: {
    server: { type: 'string' }, engine: { type: 'string' }, message: { type: 'string' }, stdin: { type: 'boolean' },
    'turn-id': { type: 'string' }, 'timeout-ms': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return console.log(sessionHelp);
  const timeout = Number(values['timeout-ms'] ?? 120_000);
  const agentKind = values.engine;
  let turnId = values['turn-id'];
  if (!z.uuid().safeParse(id).success || extra.length || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300_000)
    throw new Error(sessionHelp);
  if (action === 'run') {
    if (turnId !== undefined || (agentKind !== 'codex' && agentKind !== 'claude-code') ||
      Boolean(values.stdin) === (values.message !== undefined)) throw new Error(sessionHelp);
  } else if (action !== 'result' || !turnId?.trim() || agentKind !== undefined || values.stdin || values.message !== undefined) {
    throw new Error(sessionHelp);
  }

  const prompt = (values.stdin ? await readPrompt() : values.message)?.trim();
  if (action === 'run' && (!prompt || prompt.length > 200_000)) throw new Error('请输入 1 至 200000 个字符');
  const signal = AbortSignal.timeout(timeout);
  const request = connect(values.server, signal);
  let sessionId = id;
  try {
    if (action === 'run') {
      const project = await request('/api/projects/' + id) as ProjectSummary;
      const central = project.centralRuntime && project.executionMode === 'sandbox' && !project.workspaceId;
      const availableHost = project.workspaceId && project.hostExecution === 'connector'
        && project.hostRuntime?.status === 'online' && project.hostRuntime.engines?.some(engine => engine === agentKind);
      if (project.id !== id || project.status !== 'active' || !(central || availableHost))
        throw new Error('目标必须是集中运行的 Sandbox 项目或支持所选引擎的在线 Host 项目');
      if (central && project.sandbox?.status !== 'ready') await request('/api/projects/' + id + '/sandbox/ensure-awake', {});
      const clientRequestId = randomUUID();
      console.error('request-id', clientRequestId);
      const session = await request('/api/sessions', { projectId: id, agentKind, clientRequestId }) as Session;
      sessionId = z.uuid().parse(session.id);
      console.error('session-id', sessionId);
      if (session.projectId !== id || session.agentKind !== agentKind || session.settings.executionMode !== (central ? 'sandbox' : 'local')
        || session.status !== 'idle' || session.threadId !== null || session.archivedAt || session.turns.length)
        throw new Error('未获得指定项目的空闲新会话');
      // A second run would start another session. Never replay an ambiguous submission.
      try {
        const result = await request('/api/sessions/' + sessionId + '/turns', { prompt, clientRequestId }) as SubmitTurnResponse;
        turnId = z.string().min(1).parse(result.turnId);
      } catch (error) {
        console.error('未收到 turn-id，请先在面板检查会话，勿重复 run');
        throw error;
      }
      console.error('turn-id', turnId);
    }
    if (!turnId) throw new Error(sessionHelp);
    for (;;) {
      const turn = await readTurn(request, sessionId, turnId);
      if (turn) {
        if ((prompt && turn.prompt !== prompt) || turn.additionalUserInputs?.length)
          throw new Error('任务输入已变化，请检查面板');
        if (turn.status === 'completed') {
          const item = [...turn.items].reverse().find(i => i.type === 'agent_message');
          if (!item?.text.trim()) throw new Error('任务已完成，但没有文本回复');
          return console.log(values.json ? JSON.stringify({ sessionId, turnId, text: item.text }) : item.text);
        }
        if (turn.status !== 'running' || turn.userInputRequests?.some(r => r.status === 'pending'))
          throw new Error('任务未完成，请检查面板：' + turn.status);
      }
      await delay(1000, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) throw new Error('等待超时，请检查面板或按 turn-id 查询，勿重复 run');
    throw error;
  }
}

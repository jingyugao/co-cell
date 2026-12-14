import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CellboxClient } from '@co-cell/sandbox';
import type { Hono } from 'hono';
import { z } from 'zod';
import { execPath, execRequest, requestIdSchema, type ExecReceipt } from '../../protocol/project-exec.js';
import type { Project } from '../../protocol/types.js';
import { boundedResult, receiptStore, RequestConflict } from '../../util/exec-receipts.js';
import { HttpError } from '../../util/errors.js';
import { isCellboxProject } from '../../util/project-sandbox.js';
import { isAuthenticatedOperatorRequest } from '../access/operator.js';

export interface BoxExec {
  shared: string;
  centralRuntime?: (projectId: string) => boolean;
  project(id: string): Promise<Project | undefined>;
  client: Pick<CellboxClient, 'getBox' | 'exec' | 'getOperation' | 'getExec'>;
}

async function inspect(client: BoxExec['client'], receipt: ExecReceipt): Promise<ExecReceipt> {
  if (!receipt.operationId) return receipt;
  const unknown = { ...receipt, state: 'unknown' as const };
  try {
    const signal = AbortSignal.timeout(8000);
    let id = receipt.execId;
    if (!id) {
      const op = await client.getOperation(receipt.operationId, signal);
      if (op.id !== receipt.operationId) return unknown;
      id = op.result?.execId;
      if (!id) return op.status === 'running' || op.status === 'queued' ? receipt : unknown;
    }
    const execution = await client.getExec(id, signal);
    if (execution.id !== id || execution.operationId !== receipt.operationId || execution.boxId !== receipt.boxId) return unknown;
    if (execution.state === 'exited' && execution.result)
      return { ...receipt, execId: id, state: 'exited', result: boundedResult(execution.result) };
    return execution.state === 'running' ? { ...receipt, execId: id } : unknown;
  } catch { return unknown; }
}

export function installProjectExec(app: Hono, token: string, deps: BoxExec) {
  const { client, shared } = deps;
  app.on(['GET', 'POST'], execPath(':projectId', ':requestId'), async c => {
    if (!c.req.header('authorization') || !isAuthenticatedOperatorRequest(c.req.raw.headers, token))
      throw new HttpError(403, '需要 operator Bearer 凭据');
    c.header('Cache-Control', 'no-store');
    const { projectId, requestId } = z.object({ projectId: z.guid(), requestId: requestIdSchema }).parse(c.req.param());
    const store = receiptStore(join(shared, 'runtime/exec'), projectId, requestId);
    if (c.req.method === 'GET') {
      const receipt = await store.read();
      if (!receipt) throw new HttpError(404, '找不到执行回执');
      return c.json(await inspect(client, receipt));
    }
    const parsed = execRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || parsed.data.requestId !== requestId) throw new HttpError(400, '执行参数无效');
    const input = parsed.data;
    const existing = () => store.read(input).catch(error => {
      if (error instanceof RequestConflict) throw new HttpError(409, error.message);
      throw error;
    });
    const prior = await existing();
    if (prior) return c.json(await inspect(client, prior));
    const project = await deps.project(projectId);
    const boxId = project?.sandbox?.id;
    if (!project || project.removedAt || project.status && project.status !== 'active' ||
        !isCellboxProject(project) || !boxId || !/^[\w-]+$/.test(boxId))
      throw new HttpError(409, '项目没有可执行的 Box');
    if (input.engine && deps.centralRuntime?.(projectId)) {
      const engine = input.engine === 'claude' ? 'claude-code' : 'codex';
      throw new HttpError(409, `此项目使用集中引擎，请运行 cocell session run ${projectId} --engine ${engine} --message "任务内容"`);
    }
    const box = await client.getBox(boxId, AbortSignal.timeout(8000));
    if (box.id !== boxId || box.phase !== 'running') throw new HttpError(409, '请先启动项目 Box');
    let argv = input.argv;
    if (input.engine) {
      const pin = await readFile(join(shared, 'harness/boxes', boxId), 'utf8').catch(() => '');
      const revision = pin.trim();
      if (!/^[a-f0-9]{64}$/.test(revision)) throw new HttpError(409, 'Box 尚未绑定有效的 Harness 版本');
      argv = [`/var/lib/cellbox/shared/harness/versions/${revision}/agent-cli/${input.engine}`, ...argv];
    }
    const receipt: ExecReceipt = { projectId, requestId, boxId, generation: box.generation, state: 'unknown' };
    if (!await store.write(input, receipt, true)) return c.json((await existing())!);
    // Continue persisting the operation even when the HTTP caller disconnects.
    try {
      const op = await client.exec(boxId, { expectedGeneration: box.generation, cwd: box.workspace,
        argv, timeoutMs: input.timeoutMs }, AbortSignal.timeout(15_000));
      const running: ExecReceipt = { ...receipt, operationId: op.id, execId: op.result?.execId, state: 'running' };
      await store.write(input, running);
      return c.json(running);
    } catch { return c.json(receipt); }
  });
}

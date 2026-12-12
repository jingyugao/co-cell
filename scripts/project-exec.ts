import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { execPath, execRequest, execReceipt, requestIdSchema, type ExecReceipt, type ExecRequest } from '../protocol/project-exec.ts';
import type { Project } from '../protocol/types.js';
import { projectRuntimeType } from '../util/project-sandbox.ts';
import { receiptStore } from '../util/exec-receipts.ts';

export const execHelp = `cocell --proj <项目名或精确 ID> [选项] claude|codex [args...]
cocell --proj <项目> [选项] -- <命令> [args...]
cocell --proj <项目> exec receipt --request-id UUID [--json]
选项放在引擎或 -- 之前：--timeout-ms N (默认 30000，上限 300000) --detach --json --request-id UUID --server URL
使用 COCELL_SERVER_URL 和 operator COCELL_ACCESS_TOKEN。同一项目和 request-id 仅提交一次。
操作员可在 Box 内执行任意命令，Sandbox 是安全边界。本机项目以当前用户权限执行。
无 stdin/TUI/PTY，交互式请在 box 终端或 ssh。stdout 和 stderr 合计最多 64 KiB。`;

export function parseExec(args: string[]) {
  const [project, ...rest] = args;
  let end = 0;
  while (end < rest.length && rest[end].startsWith('-') && rest[end] !== '--')
    end += ['--timeout-ms', '--request-id', '--server'].includes(rest[end]) ? 2 : 1;
  const [command, ...argv] = rest.slice(end);
  const lookup = command === 'exec' && argv[0] === 'receipt';
  const options = rest.slice(0, end).concat(lookup ? argv.slice(1) : []);
  const { values } = parseArgs({ args: options, options: {
    server: { type: 'string' }, 'request-id': { type: 'string' }, 'timeout-ms': { type: 'string' },
    detach: { type: 'boolean' }, json: { type: 'boolean' },
  } });
  if (!project || !command || lookup && (values.detach || values['timeout-ms'] !== undefined)) throw new Error(execHelp);
  const requestId = requestIdSchema.parse(values['request-id'] ?? (lookup ? undefined : randomUUID()));
  const timeout = values['timeout-ms'];
  if (timeout !== undefined && !/^\d+$/.test(timeout)) throw new Error(execHelp);
  const input = lookup ? undefined : execRequest.parse({ requestId, argv, engine: command === '--' ? undefined : command,
    timeoutMs: timeout === undefined ? undefined : Number(timeout) });
  return { project, requestId, input, ...values };
}

async function submitLocal(root: string, cwd: string, projectId: string, input: ExecRequest) {
  const store = receiptStore(root, projectId, input.requestId);
  const receipt: ExecReceipt = { projectId, requestId: input.requestId, state: 'running' };
  if (!await store.write(input, receipt, true)) return (await store.read(input))!;
  try {
    const worker = spawn(process.execPath, [fileURLToPath(new URL('./local-exec.ts', import.meta.url))],
      { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    await once(worker, 'spawn');
    worker.unref();
    const sent = once(worker.stdin, 'finish');
    worker.stdin.end(JSON.stringify({ root, cwd, input, receipt }));
    await sent;
    return receipt;
  } catch {
    await store.write(input, { ...receipt, state: 'unknown' });
    return { ...receipt, state: 'unknown' as const };
  }
}

export async function runExec(args: string[], connect: (server?: string) => Promise<{
  root: string;
  request(path: string, input?: ExecRequest): Promise<unknown>;
  localDirectory(project: Project): Promise<string>;
}>) {
  if (['--help', '-h'].includes(args[0]) || ['--help', '-h'].includes(args[1])) return console.log(execHelp);
  let options;
  try { options = parseExec(args); } catch { throw new Error(execHelp); }
  const { input, project: selector, requestId, detach, json } = options;
  const { root, request, localDirectory } = await connect(options.server);
  const projects = await request('/api/projects') as Project[];
  const named = projects.filter(p => p.name === selector);
  const target = projects.find(p => p.id === selector) ?? (named.length === 1 ? named[0] : undefined);
  if (!target) throw new Error(named.length ? '项目重名，请指定精确 ID' : '找不到项目');
  const id = z.guid().parse(target.id);
  const path = execPath(id, requestId);
  const box = projectRuntimeType(target) === 'cellbox';
  const cwd = box ? undefined : await localDirectory(target);
  const store = receiptStore(root, id, requestId);
  const query = async () => {
    const found = box ? await request(path) : await store.read();
    if (!found) throw new Error('找不到执行回执');
    return execReceipt.parse(found);
  };
  if (input && !detach && (!json || !options['request-id'])) console.error('request-id ' + requestId);
  let receipt: ExecReceipt;
  try {
    receipt = !input ? await query() : box ? execReceipt.parse(await request(path, input)) :
      await submitLocal(root, cwd!, id, input);
    const deadline = Date.now() + (input?.timeoutMs ?? 0) + 5000;
    let interval = 50;
    while (input && !detach && receipt.state === 'running' && Date.now() < deadline) {
      await delay(interval);
      receipt = await query();
      interval = Math.min(1000, interval * 2);
    }
  } catch (error) {
    throw new Error(`request-id ${requestId}：${error instanceof Error ? error.message : '查询失败'}`);
  }
  if (json) console.log(JSON.stringify(receipt));
  else if (receipt.result) {
    process.stdout.write(receipt.result.stdout);
    process.stderr.write(receipt.result.stderr);
    if (receipt.result.truncated) console.error('\n输出已截断');
  } else console.log(requestId, receipt.state);
  process.exitCode = receipt.result?.exitCode ?? (receipt.state === 'unknown' || input && !detach ? 1 : 0);
}

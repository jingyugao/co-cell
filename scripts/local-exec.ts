import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { boundedResult, outputLimit, receiptStore } from '../util/exec-receipts.ts';
import type { ExecRequest, ExecReceipt } from '../protocol/project-exec.ts';

// The CLI sends one private request over stdin. This supervisor survives detach
// and owns the timeout and final receipt even if the CLI goes away.
let message = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) message += chunk;
const { root, cwd, input, receipt }: {
  root: string; cwd: string; input: ExecRequest; receipt: ExecReceipt;
} = JSON.parse(message);
const store = receiptStore(root, receipt.projectId, input.requestId);
const [command, ...args] = input.engine ? [input.engine, ...input.argv] : input.argv;
const env = { ...process.env };
delete env.COCELL_ACCESS_TOKEN;
delete env.COCELL_PAIRING_CODE;
const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
const output = { stdout: '', stderr: '', truncated: false };
const buffers: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
let remaining = outputLimit;
for (const key of ['stdout', 'stderr'] as const) {
  child[key].on('data', (chunk: Buffer) => {
    if (chunk.length > remaining) output.truncated = true;
    if (!remaining) return;
    buffers[key].push(chunk.subarray(0, remaining));
    remaining = Math.max(0, remaining - chunk.length);
  });
}
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  child.stdout.destroy();
  child.stderr.destroy();
}, input.timeoutMs);
const [code] = await once(child, 'close').catch(() => [127]);
clearTimeout(timer);
output.stdout = Buffer.concat(buffers.stdout).toString();
output.stderr = Buffer.concat(buffers.stderr).toString();
await store.write(input, { ...receipt, state: 'exited',
  result: boundedResult({ ...output, exitCode: timedOut ? 124 : code ?? 128 }) });

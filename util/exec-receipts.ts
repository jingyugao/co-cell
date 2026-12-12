import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execReceipt, type ExecReceipt, type ExecRequest } from '../protocol/project-exec.ts';

export const outputLimit = 64 * 1024;
export function boundedResult(result: { stdout: string; stderr: string; exitCode: number; truncated?: boolean }) {
  let remaining = outputLimit;
  let truncated = !!result.truncated;
  function take(value: string) {
    const bytes = Buffer.from(value);
    if (bytes.length <= remaining) {
      remaining -= bytes.length;
      return value;
    }
    truncated = true;
    let end = remaining;
    while (end && (bytes[end] & 0xc0) === 0x80) end--;
    remaining = 0;
    return bytes.toString('utf8', 0, end);
  }
  return { stdout: take(result.stdout), stderr: take(result.stderr), exitCode: result.exitCode, truncated };
}

export class RequestConflict extends Error {
  constructor() { super('request-id 已用于不同的执行请求'); }
}

// Publish a complete reservation atomically across processes. A lost submit response
// must leave an unknown receipt, never make the command eligible for replay.
export function receiptStore(root: string, projectId: string, requestId: string) {
  const directory = join(root, projectId);
  const path = join(directory, requestId + '.json');
  const fingerprint = (input: ExecRequest) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  async function read(input?: ExecRequest): Promise<ExecReceipt | undefined> {
    const raw = await readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (raw === undefined) return;
    const record = JSON.parse(raw);
    if (input && record.digest !== fingerprint(input)) throw new RequestConflict();
    const receipt = execReceipt.parse(record.receipt);
    if (receipt.requestId !== requestId || receipt.projectId !== projectId) throw new Error('执行回执不匹配');
    // A crashed local supervisor cannot report completion. Keep its reservation.
    if (record.expiresAt && Date.now() > record.expiresAt && receipt.state === 'running') receipt.state = 'unknown';
    return receipt;
  }
  async function write(input: ExecRequest, receipt: ExecReceipt, reserve = false) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = path + '.' + randomUUID();
    try {
      const expiresAt = !receipt.boxId && reserve ? Date.now() + input.timeoutMs + 5000 : undefined;
      await writeFile(temp, JSON.stringify({ digest: fingerprint(input), receipt, expiresAt }), { flag: 'wx', mode: 0o600 });
      if (reserve) await link(temp, path);
      else await rename(temp, path);
      return true;
    } catch (error) {
      if (reserve && (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally { await rm(temp, { force: true }); }
  }
  return { read, write };
}

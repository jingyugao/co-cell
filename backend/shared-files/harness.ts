import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function readRevision(file: string) {
  try { return (await readFile(file, 'utf8')).trim(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export async function requireHarnessRelease(shared: string, requested?: string, agentRuntime = false) {
  const root = join(shared, 'harness');
  const revision = requested ?? await readRevision(join(root, 'current'));
  if (!revision) throw new Error('尚未发布 Harness');
  if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error('Invalid Harness revision');
  const release = join(root, 'versions', revision);
  await access(join(release, 'launch'), constants.X_OK);
  await access(join(release, 'protected/setup'), constants.X_OK);
  await access(join(release, 'apply-agent.mjs'), constants.R_OK);
  if (agentRuntime) {
    try {
      await access(join(release, 'agent-cli.mjs'), constants.R_OK);
      await access(join(release, 'agent-cli/codex'), constants.X_OK);
      await access(join(release, 'agent-cli/claude'), constants.X_OK);
    } catch (error) {
      throw new Error('所选 Harness 无法读取 Sandbox 已安装的 Agent 运行配置', { cause: error });
    }
  }
  return revision;
}

/** CoCell writes the per-Box selection; the Guest reads it from the read-only mount. */
export async function selectHarness(shared: string, boxId: string, requested?: string, initial = false,
  verify?: (revision: string) => Promise<void>) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(boxId)) throw new Error('Invalid Box ID');
  const root = join(shared, 'harness'), directory = join(root, 'boxes'), pin = join(directory, boxId);
  const existing = initial ? await readRevision(pin) : undefined;
  const revision = await requireHarnessRelease(shared, existing ?? requested);
  await verify?.(revision);
  if (existing) return revision;
  return pinRelease(shared, boxId, revision, initial, verify);
}

export async function pinRelease(shared: string, boxId: string, revision: string, initial = false,
  verify?: (revision: string) => Promise<void>) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(boxId) || !/^[0-9a-f]{64}$/.test(revision))
    throw new Error('Invalid Box ID or release revision');
  const directory = join(shared, 'harness', 'boxes'), pin = join(directory, boxId);
  if (!initial && await readRevision(pin) === revision) return revision;
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const temp = join(directory, '.' + randomUUID());
  try {
    await writeFile(temp, revision + '\n', { flag: 'wx', mode: 0o644 });
    if (initial) {
      try { await link(temp, pin); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const pinned = await readRevision(pin);
        if (!pinned) throw new Error('Concurrent Harness selection disappeared');
        const winner = await requireHarnessRelease(shared, pinned);
        if (winner !== revision) await verify?.(winner);
        return winner;
      }
    } else await rename(temp, pin);
  } finally { await rm(temp, { force: true }); }
  return revision;
}

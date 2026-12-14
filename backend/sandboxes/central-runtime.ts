import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { CellboxBox, CellboxSandboxProvider } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { pinRelease, requireHarnessRelease } from '../shared-files/harness.js';
import { HttpError } from '../../util/errors.js';

export interface CentralPolicy {
  centralRuntime?: (projectId: string) => boolean;
  isCentralBox?: (boxId: string) => boolean;
}

export function usesCentralRuntime(policy: CentralPolicy, id: string, ownerKey?: string) {
  // A staged restore candidate isn't the project's active Box yet.
  const project = /^project:([^:]+)/.exec(ownerKey ?? '')?.[1];
  return Boolean(policy.isCentralBox?.(id) || project && policy.centralRuntime?.(project));
}

// A completed Box may still use the full Harness, or an older exec-only revision.
export async function selectedExecution(shared: string, boxId: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(boxId)) throw new Error('Invalid Box ID');
  const revision = await readFile(join(shared, 'harness', 'boxes', boxId), 'utf8').then(value => value.trim()).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (revision === undefined) { await requireHarnessRelease(shared); return false; }
  if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid Harness revision');
  try { await access(join(shared, 'harness', 'versions', revision, 'exec-only.mjs'), constants.R_OK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await requireHarnessRelease(shared, revision);
    return false;
  }
  return true;
}

async function executionRelease(shared: string) {
  const revision = process.env.COCELL_EXEC_RELEASE;
  if (!revision || !/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid COCELL_EXEC_RELEASE');
  const root = join(shared, 'harness', 'versions', revision);
  for (const file of ['launch', 'protected/setup', 'bin/node', 'bin/codex-exec-server'])
    await access(join(root, file), constants.X_OK);
  await access(join(root, 'exec-only.mjs'), constants.R_OK);
  return revision;
}

export async function enableCentralEngines(shared: string) {
  await executionRelease(shared);
  const revision = await requireHarnessRelease(shared, process.env.COCELL_ENGINE_RELEASE);
  const root = join(shared, 'harness', 'versions', revision);
  for (const file of ['codex/bin/codex', 'claude/claude', 'claude/claude-agent-acp'])
    await access(join(root, file), constants.X_OK);
  process.env.PATH = [join(root, 'codex/bin'), join(root, 'claude'), process.env.PATH].filter(Boolean).join(':');
}

export async function selectExecution(provider: CellboxSandboxProvider, shared: string | undefined,
  box: CellboxBox, requested?: string, signal?: AbortSignal) {
  if (!shared || !box.capabilities.workloadReleases) throw new HttpError(422, 'Sandbox 不支持挂载执行服务');
  const revision = await executionRelease(shared);
  if (requested && requested !== revision || box.harnessRevision && box.harnessRevision !== revision)
    throw new HttpError(409, '集中模式只允许使用指定的执行服务版本');
  if (box.phase !== 'running' && box.phase !== 'staged') throw new HttpError(409, 'Sandbox 无法启动执行服务');
  await pinRelease(shared, box.id, revision);
  // Guest treats PUT of a running revision as a no-op. Retry even when the pin already
  // matches, as a prior write may have succeeded just before a failed switch.
  if (box.phase === 'running') await provider.client.updateWorkload(box.id, revision, signal);
  return revision;
}

export async function verifyExecution(provider: CellboxSandboxProvider, boxId: string) {
  const endpoint = await provider.getServiceAccess(boxId, 39001);
  const url = new URL(endpoint.url);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  // The legacy revision-only PUT returns after spawn, before HOME initialization.
  const deadline = performance.now() + 12_000;
  for (let wait = 100; ; wait = Math.min(1000, wait * 2)) {
    const socket = new WebSocket(url, { headers: endpoint.headers, handshakeTimeout: 1500 });
    try {
      await once(socket, 'open');
      return;
    } catch (error) {
      if (performance.now() + wait >= deadline) throw new Error('Sandbox 执行服务尚未就绪', { cause: error });
    } finally { socket.terminate(); }
    await delay(wait);
  }
}

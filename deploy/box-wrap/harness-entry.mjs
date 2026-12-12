// CoCell CLI's internal Cellbox workload startup.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readlink, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installReleaseShell } from './release-shell.mjs';
import { attachReleaseSkills } from './release-skills.mjs';
import { startLauncher, waitForAppServer } from './launcher.mjs';
import { codexAgentArgs, readAgentRuntime } from './agent-cli.mjs';
import { startAcpHost } from './acp/host.mjs';

const release = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '');
const home = '/home/agent';
const workspace = join(home, 'workspace');

async function selectedAssets() {
  // The Harness can restart before the next project lifecycle hook.
  const selected = await readlink(join(workspace, '.cocell/agent-assets')).catch(error => {
    if (!['ENOENT', 'EINVAL'].includes(error.code)) throw error;
  });
  const installedAgent = /^\/home\/agent\/workspace\/\.cocell\/agent-versions\/[a-f0-9]{64}\/assets$/;
  const sharedAgent = /^\/var\/lib\/cellbox\/shared\/agents\/versions\/[a-f0-9]{64}\/assets$/;
  if (selected && (installedAgent.test(selected) || sharedAgent.test(selected))) {
    const info = await stat(selected).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.isDirectory()) return selected;
  }
  return join(release, 'assets');
}

export async function runHarness({ runBoxConnector, hasBoxConnector, readBoxCredential, bootstrapToolCredentials }) {
  const shutdown = new AbortController();
  const abort = () => shutdown.abort();
  process.on('SIGTERM', abort);
  process.on('SIGINT', abort);
  const lock = createServer(socket => socket.destroy());
  const readyFile = process.env.CELLBOX_WORKLOAD_READY_FILE;
  const assignedBoxId = process.env.CELLBOX_BOX_ID;
  const log = message => console.error(`co-cell serve: ${message}`);
  try {
    // The kernel releases the name on exit, including after a crash. Acquire
    // it before mutating HOME or touching either native engine or Gateway.
    const { dev, ino } = await stat(workspace, { bigint: true });
    lock.listen(`\0cocell-serve-${dev}-${ino}`);
    try { await once(lock, 'listening'); }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      log('Harness is already running in this workspace');
      return 1;
    }
    if (shutdown.signal.aborted) return 0;
    const assets = await selectedAssets();
    const runtime = await readAgentRuntime(home, workspace);
    const harnesses = runtime?.revision ? runtime.harnesses : undefined;
    process.env.COCELL_HARNESS_BIN = join(release, 'bin');
    process.env.PATH = [process.env.PATH, process.env.COCELL_HARNESS_BIN, join(release, 'codex/bin'),
      join(release, 'codex/codex-path'), join(release, 'claude')].filter(Boolean).join(':');
    await bootstrapToolCredentials({ home, assignedBoxId, signal: shutdown.signal, log });
    if (shutdown.signal.aborted) return 0;
    await installReleaseShell(home, release);
    await attachReleaseSkills({ release, assets, home, workspace });

    const markReady = async signal => {
      if (signal.aborted) return;
      if (readyFile) await writeFile(readyFile, '', { flag: 'wx', mode: 0o600 });
      log('Harness ready');
    };
    // Only the authenticated tunnel can invoke operator-only ACP actions.
    const takeoverToken = randomUUID();
    return await startLauncher({
      assets, workspace, agentHome: home, signal: shutdown.signal, log, requireAcp: Boolean(readyFile),
      codexOverrides: codexAgentArgs(harnesses?.codex),
      codex: join(release, 'codex/bin/codex'),
      acpHost: async options => {
        const command = join(release, 'claude/claude-agent-acp');
        const claude = join(release, 'claude/claude');
        await Promise.all([access(command, constants.X_OK), access(claude, constants.X_OK)]);
        return startAcpHost({ ...options, takeoverToken, command, claude, agentModel: harnesses?.['claude-code'] });
      },
      connector: async options => {
        const { signal, sharedDirectory } = options;
        await waitForAppServer(signal);
        if (signal.aborted) return;
        // Older mounted Guests bind the protected slot but omit the Box ID from the workload environment.
        const legacyBox = assignedBoxId ? undefined : await readBoxCredential(undefined, sharedDirectory, signal).catch(() => undefined);
        const boxId = assignedBoxId || legacyBox?.boxId;
        // A pre-provisioned Box needs an authenticated Gateway heartbeat for
        // readiness. Unbound Boxes still poll for credentials after local readiness.
        if (!legacyBox && !await hasBoxConnector(boxId, sharedDirectory)) {
          await markReady(signal);
          return runBoxConnector({ ...options, takeoverToken, boxId });
        }
        const healthy = Promise.withResolvers();
        const stop = new AbortController();
        const connection = runBoxConnector({ ...options, takeoverToken, boxId, onHealthy: healthy.resolve,
          signal: AbortSignal.any([signal, stop.signal]) });
        try {
          await Promise.race([healthy.promise, connection]);
          await markReady(signal);
          await connection;
        } finally {
          stop.abort();
          await connection;
        }
      },
    });
  } finally {
    lock.close();
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
  }
}

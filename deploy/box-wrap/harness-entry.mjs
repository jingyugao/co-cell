// CoCell CLI's internal Cellbox workload startup.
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

async function selectedAssets(native) {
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
  if (native) throw new Error('Missing installed Agent assets');
  return join(release, 'assets');
}

export function runHarness(options) {
  return runWorkload(options);
}

export async function runCellbox(commands, connector) {
  if (process.platform !== 'linux' || process.getuid() === 0 || process.env.HOME !== home ||
      process.env.COCELL_HARNESS_BIN || process.env.COCELL_ACCESS_TOKEN || process.env.COCELL_PAIRING_CODE)
    throw new Error('cocell up --cellbox requires a dedicated Cellbox agent environment');
  if (!commands.codex || !commands.claude || !commands.acp)
    throw new Error('cocell up --cellbox requires codex, claude and claude-agent-acp');
  try {
    return await runWorkload(connector, commands);
  } catch {
    // Native startup errors and Guest diagnostics may contain secrets.
    throw new Error('cocell up --cellbox failed. Check the Box binding and installed Agent configuration.');
  }
}

async function runWorkload({ runBoxConnector, hasBoxConnector, readBoxCredential, bootstrapToolCredentials }, native) {
  const shutdown = new AbortController();
  const abort = () => shutdown.abort();
  process.on('SIGTERM', abort);
  process.on('SIGINT', abort);
  const lock = createServer(socket => socket.destroy());
  const readyFile = process.env.CELLBOX_WORKLOAD_READY_FILE;
  const assignedBoxId = process.env.CELLBOX_BOX_ID;
  const log = message => console.error((native ? 'cocell up --cellbox: ' : 'co-cell serve: ') + message);
  let startupConnection, deadline;
  let ready = false;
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
    if (shutdown.signal.aborted) return native ? 1 : 0;
    const assets = await selectedAssets(native);
    const runtime = await readAgentRuntime(home, workspace);
    const harnesses = runtime?.revision ? runtime.harnesses : undefined;
    if (native) {
      if (!harnesses) throw new Error('Agent is not installed');
      if (harnesses.codex?.credential) {
        log('Codex provider credentials require co-cell serve');
        return 1;
      }
      const sharedDirectory = '/var/lib/cellbox/shared';
      await access(join(sharedDirectory, 'runtime/config.json'), constants.R_OK);
      const { signal } = shutdown;
      const binding = await readBoxCredential(assignedBoxId, sharedDirectory, signal);
      if (!binding) throw new Error('Missing Box binding');
      // Authenticate before starting either loopback service. The Gateway can
      // send channels immediately, so refuse opens until both engines are up.
      const healthy = Promise.withResolvers();
      deadline = setTimeout(abort, 30_000);
      startupConnection = runBoxConnector({ boxId: binding.boxId, sharedDirectory, signal, log,
        onHealthy: healthy.resolve, canOpen: () => ready, onDisconnect: () => { if (!ready) abort(); } });
      await Promise.race([healthy.promise, startupConnection]);
      if (signal.aborted) return 1;
    } else {
      process.env.COCELL_HARNESS_BIN = join(release, 'bin');
      process.env.PATH = [process.env.PATH, process.env.COCELL_HARNESS_BIN, join(release, 'codex/bin'),
        join(release, 'codex/codex-path'), join(release, 'claude')].filter(Boolean).join(':');
      await bootstrapToolCredentials({ home, assignedBoxId, signal: shutdown.signal, log });
      if (shutdown.signal.aborted) return 0;
      await installReleaseShell(home, release);
      await attachReleaseSkills({ release, assets, home, workspace });
    }

    const markReady = async signal => {
      if (signal.aborted) return;
      if (readyFile) await writeFile(readyFile, '', { flag: 'wx', mode: 0o600 });
      ready = true;
      clearTimeout(deadline);
      log('Harness ready');
    };
    const status = await startLauncher({
      assets, workspace, agentHome: home, signal: shutdown.signal, log, requireAcp: Boolean(native || readyFile),
      codexOverrides: codexAgentArgs(harnesses?.codex),
      codex: native?.codex ?? join(release, 'codex/bin/codex'),
      acpHost: async options => {
        const command = native?.acp ?? join(release, 'claude/claude-agent-acp');
        const claude = native?.claude ?? join(release, 'claude/claude');
        await Promise.all([access(command, constants.X_OK), access(claude, constants.X_OK)]);
        return startAcpHost({ ...options, command, claude, agentModel: harnesses?.['claude-code'] });
      },
      connector: async options => {
        const { signal, sharedDirectory } = options;
        await waitForAppServer(signal);
        if (signal.aborted) return;
        if (native) return markReady(signal);
        // Older mounted Guests bind the protected slot but omit the Box ID from the workload environment.
        const legacyBox = assignedBoxId ? undefined : await readBoxCredential(undefined, sharedDirectory, signal).catch(() => undefined);
        const boxId = assignedBoxId || legacyBox?.boxId;
        // A pre-provisioned Box needs an authenticated Gateway heartbeat for
        // readiness. Unbound Boxes still poll for credentials after local readiness.
        if (!legacyBox && !await hasBoxConnector(boxId, sharedDirectory)) {
          await markReady(signal);
          return runBoxConnector({ ...options, boxId });
        }
        const healthy = Promise.withResolvers();
        const stop = new AbortController();
        const connection = runBoxConnector({ ...options, boxId, onHealthy: healthy.resolve,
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
    return native && !ready ? status || 1 : status;
  } finally {
    clearTimeout(deadline);
    if (startupConnection) {
      abort();
      await startupConnection;
    }
    lock.close();
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
  }
}

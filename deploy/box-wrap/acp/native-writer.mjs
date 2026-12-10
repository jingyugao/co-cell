import { constants, readFileSync } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

function processIdentity(stat) {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/ +/);
  if (fields.length < 20) throw new Error('Invalid process identity');
  if (fields[0] === 'Z' || fields[0] === 'X') return;
  return { group: Number(fields[2]), start: fields[19] };
}

const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH';

async function readRegistryRow(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16384) return;
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error('Unstable Claude process registry');
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (!gone(error)) throw error;
  } finally { await file?.close(); }
}

export async function findClaudeWriters(configDirectory, nativeId, workerGroups = new Set()) {
  const registry = join(configDirectory, 'sessions');
  let entries;
  try { entries = await readdir(registry, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  const writers = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[1-9][0-9]*\.json$/.test(entry.name)) continue;
    const pid = Number(entry.name.slice(0, -5));
    if (!Number.isSafeInteger(pid)) continue;
    let identity;
    try { identity = processIdentity(await readFile(`/proc/${pid}/stat`, 'utf8')); }
    catch (error) { if (gone(error)) continue; throw error; }
    if (!identity || workerGroups.has(identity.group)) continue;
    const row = await readRegistryRow(join(registry, entry.name));
    if (row?.pid !== pid || row.sessionId !== nativeId) continue;
    // Read-only task status can use liveness when older rows lack procStart.
    if (row.procStart == null) writers.push({ pid });
    else if (String(row.procStart) === identity.start) writers.push({ pid, start: identity.start });
  }
  return writers.sort((a, b) => a.pid - b.pid);
}

export async function observeClaudeWriters(configDirectory, nativeId) {
  return (await findClaudeWriters(configDirectory, nativeId)).length > 0;
}

function liveIdentity(pid, start) {
  try {
    const identity = processIdentity(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    if (identity?.start === start) return identity;
  } catch (error) { if (!gone(error)) throw error; }
}

/** Recheck the registry and Linux process identity immediately before each signal. */
export async function stopClaudeWriters(configDirectory, nativeId, writers, workerGroups) {
  async function signalAll(targets, signal) {
    for (const { pid, start } of targets) {
      const row = await readRegistryRow(join(configDirectory, 'sessions', pid + '.json'));
      const identity = liveIdentity(pid, start);
      if (!identity) continue;
      if (pid === process.pid || workerGroups().has(identity.group) ||
          row?.pid !== pid || row.sessionId !== nativeId || String(row.procStart) !== start)
        throw new Error('Claude process identity changed');
      try { process.kill(pid, signal); }
      catch (error) { if (!gone(error)) throw error; }
    }
  }
  async function waitForExit(targets, timeout) {
    const deadline = performance.now() + timeout;
    let live;
    while ((live = targets.filter(({ pid, start }) => liveIdentity(pid, start))).length && performance.now() < deadline)
      await delay(50);
    return live;
  }
  await signalAll(writers, 'SIGTERM');
  const remaining = await waitForExit(writers, 1500);
  if (!remaining.length) return;
  await signalAll(remaining, 'SIGKILL');
  if ((await waitForExit(remaining, 1000)).length) throw new Error('Claude processes did not exit');
}

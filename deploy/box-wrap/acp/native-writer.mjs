import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

function processIdentity(stat) {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/ +/);
  if (fields.length < 20) throw new Error('Invalid process identity');
  return { state: fields[0], group: Number(fields[2]), start: fields[19] };
}

/** Observe the local Claude Code process registry, including noninteractive SDK/CLI writers. */
export async function observeClaudeWriters(configDirectory, nativeId, workerPid) {
  const registry = join(configDirectory, 'sessions');
  let entries;
  try { entries = await readdir(registry, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
  // WSL uses the local Linux PID namespace. Old entries are common after stale
  // terminals, so validate liveness and, when available, the process start time.
  for (const entry of entries) {
    if (!entry.isFile() || !/^[1-9][0-9]*\.json$/.test(entry.name)) continue;
    const pid = Number(entry.name.slice(0, -5));
    let identity;
    try { identity = processIdentity(await readFile(`/proc/${pid}/stat`, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; throw error; }
    if (identity.state === 'Z' || identity.state === 'X' || identity.group === workerPid) continue;
    let file;
    try {
      file = await open(join(registry, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 16384) continue;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) throw new Error('Unstable Claude process registry');
      const row = JSON.parse(bytes.toString('utf8'));
      if (row.pid !== pid || row.sessionId !== nativeId) continue;
      if (row.procStart !== undefined && String(row.procStart) !== identity.start) continue;
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    } finally { await file?.close(); }
  }
  return false;
}

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// Never source user shell profiles or inherit provider credentials from a previous workload.
const root = import.meta.dirname;
const { HOME, CELLBOX_BOX_ID, CELLBOX_WORKLOAD_READY_FILE } = process.env;
const env = { HOME, CELLBOX_BOX_ID, PATH: root + '/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', USER: 'agent' };
const endpoint = { host: '127.0.0.1', port: 39001 };
async function listening() {
  const socket = createConnection(endpoint);
  try { await once(socket, 'connect', { signal: AbortSignal.timeout(250) }); return true; }
  catch { return false; }
  finally { socket.destroy(); }
}

let child, stopping = false;
function stop() {
  stopping = true;
  child?.kill();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
try {
  if (!HOME || await listening()) throw Error();
  const cwd = HOME + '/workspace';
  await mkdir(cwd, { recursive: true });
  // The optional installation-owned initializer handles existing HOME and partial retries.
  child = spawn(process.execPath, [root + '/cli/init/initialize.mjs'], { env, cwd, timeout: 8000, stdio: 'ignore' });
  if ((await once(child, 'close'))[0] !== 0 || stopping) throw Error();
  child = spawn(root + '/bin/codex-exec-server', ['--listen', 'ws://127.0.0.1:39001'], { env, cwd, stdio: 'inherit' });
  const closed = once(child, 'close');
  const deadline = Date.now() + 2000;
  while (!await listening()) {
    if (stopping || Date.now() >= deadline) throw Error();
    await Promise.race([closed.then(() => { throw Error(); }), delay(50)]);
  }
  if (CELLBOX_WORKLOAD_READY_FILE) await writeFile(CELLBOX_WORKLOAD_READY_FILE, '', { flag: 'wx', mode: 0o600 });
  await closed;
  if (!stopping) throw Error();
} catch {
  child?.kill();
  if (!stopping) {
    console.error('Cellbox workspace initialization or exec-server failed');
    process.exitCode = 1;
  }
}

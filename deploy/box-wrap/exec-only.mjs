import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// Only the mounted workload's non-root identity may initialize the fixed Box HOME.
const root = import.meta.dirname;
const { CELLBOX_BOX_ID, CELLBOX_WORKLOAD_READY_FILE } = process.env;
const env = { HOME: '/home/agent', CELLBOX_BOX_ID, PATH: root + '/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', USER: 'agent' };
const cwd = env.HOME + '/workspace';
async function listening() {
  const socket = createConnection({ host: '127.0.0.1', port: 39001 });
  try { await once(socket, 'connect', { signal: AbortSignal.timeout(250) }); return true; }
  catch { return false; }
  finally { socket.destroy(); }
}

let child, stopping = false, stage = 'identity';
function stop() {
  stopping = true;
  child?.kill();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
try {
  if (!process.getuid()) throw Error();
  stage = 'port-in-use';
  if (await listening()) throw Error();
  stage = 'workspace';
  await mkdir(cwd, { recursive: true });
  // The installed SSH ProxyCommand resolves Node and its helper through
  // this immutable release. Existing HOME links remain owned by their creator.
  stage = 'home-link';
  await symlink(root, env.HOME + '/.cocell-harness').catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  // The site initializer handles existing HOME and partial retries. Never log
  // its output or pass through environment credentials from a prior workload.
  stage = 'home-init';
  child = spawn(root + '/bin/node', [root + '/assets/cli/init/initialize.mjs'], { env, cwd, timeout: 8000, stdio: 'ignore' });
  if ((await once(child, 'close'))[0] !== 0 || stopping) throw Error();
  stage = 'exec-start';
  child = spawn(root + '/bin/codex-exec-server', ['--listen', 'ws://127.0.0.1:39001'], { env, cwd, stdio: 'ignore' });
  const closed = once(child, 'close');
  const deadline = Date.now() + 2000;
  while (!await listening()) {
    if (stopping || Date.now() >= deadline) throw Error();
    await Promise.race([closed.then(() => { throw Error(); }), delay(50)]);
  }
  stage = 'ready-file';
  if (CELLBOX_WORKLOAD_READY_FILE) await writeFile(CELLBOX_WORKLOAD_READY_FILE, '', { flag: 'wx', mode: 0o600 });
  stage = 'exec-exit';
  await closed;
  if (!stopping) throw Error();
} catch (error) {
  child?.kill();
  if (!stopping) {
    const reason = /^E[A-Z_]{1,32}$/.test(error.code) ? error.code : child?.signalCode ?? child?.exitCode ?? 'unknown';
    console.error('Cellbox executor failed', stage, reason);
    process.exitCode = 1;
  }
}

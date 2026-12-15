// Executed as group leader by the protected dispatcher, including older releases.
// No token or credential files travel over this channel. The request ends only after the CLI exits.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';

async function run() {
  const [tool, timeout, executable, ...args] = process.argv.slice(2);
  const value = (await readFile('/var/lib/cellbox/shared/runtime/api-proxy-origin', 'utf8')).trim();
  const origin = new URL(value);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== value) throw new Error();
  const lease = (origin.protocol === 'https:' ? https : http)(origin, {
    path: '/proxy/_cocell/tools/' + tool + '/lease', method: 'POST', agent: false,
    headers: { 'content-type': 'application/octet-stream', 'content-length': '1' },
  });
  const response = await new Promise((resolve, reject) => {
    lease.once('response', resolve).on('error', reject).setTimeout(8000, () => lease.destroy(new Error()));
    lease.flushHeaders();
  });
  if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/octet-stream') {
    response.destroy();
    throw new Error();
  }
  const stop = () => { process.kill(-process.pid, 'SIGKILL'); };
  response.on('error', stop).on('close', stop).setTimeout(2000, stop);
  const timer = setTimeout(stop, Number(timeout));
  try {
    await new Promise((resolve, reject) => response.once('data', chunk => chunk[0] === 46 ? resolve() : reject()));
    if (response.destroyed) throw new Error();
    return await new Promise((resolve, reject) => {
      spawn(executable, args, { stdio: 'inherit' }).once('error', reject).once('close', code => resolve(code ?? 1));
    });
  } finally {
    clearTimeout(timer);
    response.off('close', stop).off('timeout', stop).off('error', stop).on('error', () => {}).setTimeout(1000, () => response.destroy());
    lease.end('.');
  }
}
try { process.exitCode = await run(); }
catch { console.error('CoCell: native authorization unavailable.'); process.exitCode = 1; }

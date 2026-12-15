import { spawn } from 'node:child_process';
import { chmod, lstat, mkdtemp, rm, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { constants } from 'node:os';
import { pathToFileURL } from 'node:url';

const binaries = {
  'lark-cli': '/usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli',
  meegle: '/usr/local/lib/node_modules/@lark-project/meegle/bin/meegle-linux-' + process.arch,
};

function valid(expected, { tool, args, timeoutMs, user, ...extra }) {
  return tool === expected && !Object.keys(extra).length &&
    Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30_000 &&
    (tool === 'meegle' ? typeof user === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user) : user === undefined) &&
    Array.isArray(args) && args.length <= 32 && args.every(arg => typeof arg === 'string' && !arg.includes('\0')) &&
    args.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) <= 8192;
}

// One fixed executable and a private temporary workspace per invocation. The
// mounted HOME belongs to this tool alone. Never log args or either stream.
async function execute({ tool, args, user }, signal, launch) {
  const cwd = await mkdtemp('/tmp/cocell-cli-');
  const env = { TMPDIR: cwd, HOME: '/home/debug', LANG: 'C.UTF-8', XDG_CONFIG_HOME: '/home/debug/.config',
    XDG_DATA_HOME: '/home/debug/.local/share', ...(user && { USER: user }) };
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = launch(binaries[tool], args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout = [], stderr = [];
      let size = 0, failed = false;
      const stop = () => {
        failed = true;
        if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      };
      const collect = stream => chunk => {
        if (failed) return;
        if ((size += chunk.length) > 1024 * 1024) return stop();
        stream.push(chunk);
      };
      child.stdout.on('data', collect(stdout)).on('error', stop);
      child.stderr.on('data', collect(stderr)).on('error', stop);
      signal.addEventListener('abort', stop, { once: true });
      child.once('error', stop);
      // Retain the slot until the process and both pipes have closed.
      child.once('close', (code, reason) => {
        signal.removeEventListener('abort', stop);
        if (failed) return reject(new Error());
        resolve({ stdout: Buffer.concat(stdout).toString('base64'), stderr: Buffer.concat(stderr).toString('base64'),
          exitCode: code ?? 128 + (constants.signals[reason] ?? 0) });
      });
    });
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

export function createRelay(tool, launch = spawn) {
  if (!Object.hasOwn(binaries, tool)) throw new Error('Unknown CLI runner');
  let busy = false;
  const server = createServer(async (req, res) => {
    const fail = status => res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":"Tool unavailable"}');
    const size = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== '/run' || req.headers['content-type'] !== 'application/json' ||
        !Number.isSafeInteger(size) || size < 1 || size > 64 * 1024) return fail(400);
    let input;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString());
      if (!valid(tool, input)) return fail(400);
    } catch { return fail(400); }
    if (res.destroyed) return;
    if (busy) return fail(409);
    busy = true;
    const cancel = new AbortController();
    const timeout = AbortSignal.timeout(input.timeoutMs);
    const signal = AbortSignal.any([timeout, cancel.signal]);
    res.once('close', () => cancel.abort());
    try {
      const result = await execute(input, signal, launch);
      signal.throwIfAborted();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch { if (!res.destroyed) fail(timeout.aborted ? 504 : 502); }
    finally { busy = false; }
  });
  server.requestTimeout = server.headersTimeout = 5000;
  server.maxConnections = 16;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const server = createRelay(process.argv[2]);
  const dir = '/run/cocell-oauth';
  const parent = await lstat(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o777) !== 0o700)
    throw new Error('Invalid relay socket directory');
  const socket = dir + '/relay.sock';
  const stale = await lstat(socket).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (stale) {
    if (!stale.isSocket() || stale.uid !== process.getuid()) throw new Error('Invalid relay socket');
    await unlink(socket);
  }
  server.listen(socket, () => chmod(socket, 0o600));
}

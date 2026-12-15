import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdtemp, open, realpath, rm, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { managedOAuthArgs } from './oauth-http.mjs';

const home = '/home/debug';
const limit = 4 * 1024 * 1024;
const binaries = {
  'lark-cli': '/usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli',
  meegle: '/usr/local/lib/node_modules/@lark-project/meegle/bin/meegle-linux-' + process.arch,
};
const socket = '/run/cocell-oauth/relay.sock';

async function stat(path) {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
}

function profileOverrides(data) {
  return Object.keys(data).some(key => /url|endpoint|proxy|server|exec|binding|domain|provider/i.test(key));
}

// Read only the tool's existing configuration, never a path supplied by the
// calling Box. CLI configuration can itself contain host and secret overrides.
export async function checkProfile(tool, root = home) {
  const dir = root + (tool === 'meegle' ? '/.meegle' : '/.lark-cli');
  if (await realpath(dir) !== dir || await stat(dir + '/proxy_config.json')) throw new Error();
  const file = await open(dir + '/config.json', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 256 * 1024) throw new Error();
    const data = JSON.parse(await file.readFile('utf8'));
    if (profileOverrides(data)) throw new Error();
    if (tool === 'meegle') {
      const profile = data.profiles?.[data.current];
      if (typeof data.current !== 'string' || !/^[\w-]{1,128}$/.test(data.current) ||
          !profile || Object.keys(data.profiles).length !== 1 || !Object.hasOwn(data.profiles, data.current) ||
          !['project.feishu.cn', 'meegle.com'].includes(profile.host) || profileOverrides(profile)) throw new Error();
    } else {
      const app = data.apps?.[0];
      if (!Array.isArray(data.apps) || data.apps.length !== 1 || !Array.isArray(app.users) || app.users.length !== 1 ||
          !['feishu', 'lark'].includes(app.brand) || app.appSecret?.source !== 'keychain' ||
          typeof app.appId !== 'string' || !/^[\w-]{1,128}$/.test(app.appId) ||
          app.appSecret.id !== 'appsecret:' + app.appId || profileOverrides(app)) throw new Error();
    }
  } finally { await file.close(); }
}

async function execute({ tool, args, user }, signal) {
  await checkProfile(tool);
  signal.throwIfAborted();
  const cwd = await mkdtemp('/tmp/oauth-read-');
  const env = { TMPDIR: cwd, HOME: home, LANG: 'C.UTF-8', XDG_CONFIG_HOME: home + '/.config', XDG_DATA_HOME: home + '/.local/share',
    ...(user && { USER: user }) };
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = execFile(binaries[tool], args, {
        cwd, env, killSignal: 'SIGKILL', maxBuffer: limit, encoding: 'buffer',
      }, (error, stdout) => error ? reject(new Error()) : resolve(stdout));
      // Keep the identity busy until the process actually exits, even after a disconnect.
      const stop = () => child.kill('SIGKILL');
      signal.addEventListener('abort', stop, { once: true });
      child.once('close', () => signal.removeEventListener('abort', stop));
      child.stdin?.end();
    });
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

function valid({ tool, args, timeoutMs, user, ...extra }) {
  return !Object.keys(extra).length && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 30_000 &&
    (tool === 'meegle' ? typeof user === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user) : user === undefined) &&
    Array.isArray(args) && args.length <= 32 && args.every(arg => typeof arg === 'string' && !arg.includes('\0')) &&
    args.reduce((sum, arg) => sum + Buffer.byteLength(arg), 0) <= 8192 && managedOAuthArgs(tool, args);
}

function success(tool, stdout) {
  if (!Buffer.isBuffer(stdout) || stdout.length > limit) return false;
  const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(stdout), (key, item) => {
    if (/^(?:access_?token|refresh_?token|user_access_token|tenant_access_token|app_?secret|authorization|client_secret)$/i.test(key))
      throw new Error();
    return item;
  });
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error || value.ok === false) return false;
  if (tool === 'lark-cli') return value.ok === true && value.identity === 'user' && !!value.data && !value.dry_run;
  return !!value.work_item_attribute && typeof value.work_item_attribute === 'object';
}

export function createRelay(run = execute) {
  const busy = new Set();
  const server = createServer(async (req, res) => {
    const fail = status => res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":"Tool unavailable"}');
    const size = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== '/read' || req.headers['content-type'] !== 'application/json' ||
        !Number.isSafeInteger(size) || size < 1 || size > 64 * 1024) return fail(400);
    let input;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      input = JSON.parse(Buffer.concat(chunks).toString());
      if (!valid(input)) return fail(400);
    } catch { return fail(400); }
    if (res.destroyed) return;
    if (busy.has(input.tool)) return fail(409);
    busy.add(input.tool);
    const cancel = new AbortController();
    const timeout = AbortSignal.timeout(input.timeoutMs);
    const signal = AbortSignal.any([timeout, cancel.signal]);
    res.once('close', () => cancel.abort());
    try {
      const output = await run(input, signal);
      if (signal.aborted || !success(input.tool, output)) throw new Error();
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': output.length }).end(output);
    } catch { if (!res.destroyed) fail(timeout.aborted ? 504 : 502); }
    finally { busy.delete(input.tool); }
  });
  server.requestTimeout = server.headersTimeout = 5000;
  server.maxConnections = 16;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const stale = await stat(socket);
  if (stale) {
    if (!stale.isSocket() || stale.uid !== process.getuid()) throw new Error('Invalid relay socket');
    await unlink(socket);
  }
  createRelay().listen(socket, () => chmod(socket, 0o600));
}

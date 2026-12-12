import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { open, readdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, normalize } from 'node:path';
import { decodeWorkingDirectory } from '../../util/tool-working-directory.mjs';
import { toolRuntimeBoxId } from '../../util/tool-runtime-identity.mjs';
import { validateDynamicToolExecution } from '../../util/dynamic-tool-config.mjs';

export class ToolAuthorizationError extends Error {}
async function authorizationError(response) {
  let detail = '';
  if (response.status >= 400 && response.status < 500 && response.headers.get('content-type')?.includes('application/json')) {
    const reader = response.body?.getReader();
    try {
      if (reader) {
        const chunks = []; let size = 0;
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.length; if (size > 4096) break; chunks.push(value);
        }
        if (size <= 4096) {
          const value = JSON.parse(Buffer.concat(chunks).toString());
          if (typeof value.error === 'string') detail = value.error.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1024);
        }
      }
    } catch { /* Keep the status if the broker response is malformed. */ }
    finally { await reader?.cancel().catch(() => {}); }
  }
  return new ToolAuthorizationError(`Tool authorization failed (HTTP ${response.status})${detail ? ': ' + detail : ''}`);
}

function safePath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 256 && !path.startsWith('/') && normalize(path) === path &&
    !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
}

/** Root debug CLIs create 0600 files. Keep their native HOME editable by its
 * existing owner without changing bytes, modes, or following symlinks. */
export async function restoreCredentialOwnership(home, roots = []) {
  if (!Array.isArray(roots) || roots.length > 16 || roots.some(path => !safePath(path)))
    throw new Error('Invalid credential roots');
  if (process.getuid?.() !== 0 || !roots.length) return;
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const root = await open(home, directoryFlags);
  try {
    const owner = await root.stat();
    if (owner.uid === 0) return;
    let visited = 0;
    const child = async (parent, name, directory = false) => {
      try { return await open(`/proc/self/fd/${parent.fd}/${name}`, directory ? directoryFlags : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) { if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) return null; throw error; }
    };
    const repair = async (handle, depth = 0) => {
      if (++visited > 4096 || depth > 32) throw new Error('Credential directory is too large');
      const info = await handle.stat();
      if (!info.isFile() && !info.isDirectory()) return;
      if (info.uid !== owner.uid || info.gid !== owner.gid) await handle.chown(owner.uid, owner.gid);
      if (!info.isDirectory()) return;
      for (const name of await readdir(`/proc/self/fd/${handle.fd}`)) {
        const entry = await child(handle, name);
        if (entry) { try { await repair(entry, depth + 1); } finally { await entry.close(); } }
      }
    };
    const descend = async (parent, parts) => {
      const entry = await child(parent, parts[0], parts.length > 1);
      if (!entry) return;
      try { if (parts.length > 1) await descend(entry, parts.slice(1)); else await repair(entry); }
      finally { await entry.close(); }
    };
    for (const path of roots) await descend(root, path.split('/'));
  } finally { await root.close(); }
}
/** Tools run as root to read credentials. Files they create in the agent HOME
 * join the agent's group as group-writable; the 0700 credential HOME keeps its
 * own files unreachable. */
async function agentGroup(agentHome) {
  if (process.getuid?.() !== 0) return undefined;
  const { gid } = await stat(agentHome);
  return gid === 0 ? undefined : gid;
}
async function execute(executable, args, env, cwd, timeoutMs, gid) {
  if (gid !== undefined) process.umask(0o002);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...(gid !== undefined ? { gid } : {}) });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '', size = 0;
    const collect = target => chunk => { size += chunk.length; if (size <= 1024 * 1024) { if (target === 'out') stdout += chunk; else stderr += chunk; } };
    child.stdout.on('data', collect('out')); child.stderr.on('data', collect('err'));
    const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } };
    // The native command has its own process group. Forward cancellation from the guest.
    process.on('SIGTERM', kill);
    const timer = setTimeout(kill, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      process.removeListener('SIGTERM', kill);
    };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (code, signal) => { cleanup(); resolve({ exitCode: signal ? 124 : code ?? 1, stdout, stderr }); });
  });
}

function executionDetails(execution, home, credential) {
  if (execution === undefined) return null;
  validateDynamicToolExecution(execution, { credentialAvailable: Boolean(credential) });
  const env = {};
  for (const [key, template] of Object.entries(execution.env)) {
    env[key] = template.replaceAll('${HOME}', home).replaceAll('${CREDENTIAL}', credential ?? '');
  }
  return { executable: execution.executable, args: execution.args, env, timeoutMs: execution.timeoutMs };
}

async function runtimeConfig(config) {
  config ??= JSON.parse(await readFile(process.env.COCELL_TOOL_RUNTIME, 'utf8'));
  if (config?.mode !== 'home') throw new Error(`Unsupported tool runtime mode '${String(config?.mode)}'; rebuild the Sandbox with mounted HOME credentials`);
  const boxId = toolRuntimeBoxId(config.boxId);
  if (!boxId) throw new Error('Invalid Box identity');
  const base = new URL(config.url);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/')
    throw new Error('Invalid broker origin');
  return { base, boxId, catalogToken: config.catalogToken, bootstrapToken: config.bootstrapToken };
}

export async function printBootstrapIdentity() {
  const { base, boxId, bootstrapToken } = await runtimeConfig();
  process.stdout.write(JSON.stringify(bootstrapToken ? { boxId, url: base.origin, token: bootstrapToken } : {}));
}

export async function printBoxConnectorCredential() {
  const config = JSON.parse(await readFile(process.env.COCELL_TOOL_RUNTIME, 'utf8'));
  const { boxId } = await runtimeConfig(config);
  if (config.connector?.boxId !== boxId) throw new Error('Box Connector is not provisioned');
  process.stdout.write(JSON.stringify(config.connector));
}

export async function listProtectedTools() {
  const { base, boxId, catalogToken } = await runtimeConfig();
  if (!/^[a-f0-9]{64}$/.test(catalogToken ?? '')) throw new Error('Tool catalog is not provisioned');
  const response = await fetch(new URL('/api/tool-runtime/catalog', base), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + catalogToken },
    body: JSON.stringify({ boxId }),
  });
  if (!response.ok) throw await authorizationError(response);
  for (const { name, credentials } of await response.json()) {
    console.log([name, credentials?.join(', ')].filter(Boolean).join('\t'));
  }
}

/** Authorize access, then execute against native files in the mounted HOME. */
export async function runProtectedTool(tool, inputArgs, options = {}) {
  if (!/^[A-Za-z][A-Za-z0-9_.\-]{0,63}$/.test(tool)) throw new Error('Invalid protected tool name');
  const invocation = await decodeWorkingDirectory(inputArgs, options.agentHome);
  inputArgs = invocation.args;
  options = { ...options, ...(invocation.cwd ? { cwd: invocation.cwd } : {}) };
  const { base, boxId } = await runtimeConfig(options.config);
  const response = await (options.fetch ?? fetch)(new URL('/api/tool-runtime/authorize', base), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ boxId, tool, args: inputArgs }),
  });
  if (!response.ok) throw await authorizationError(response);
  const setup = await response.json();
  if (setup.tool !== tool || setup.home !== '/home/debug' ||
      (setup.path !== undefined && !safePath(setup.path)) ||
      !Array.isArray(setup.args) || setup.args.length > 32 ||
      setup.args.some(arg => typeof arg !== 'string' || arg.includes('\0')))
    throw new Error('Invalid tool authorization');
  const home = options.homeRoot ?? setup.home;
  // Native tools may spawn each other. This PATH bypasses agent-side wrappers.
  const env = { PATH: [options.binaryRoot, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':'),
    HOME: home, LANG: 'C.UTF-8', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share') };
  const credential = setup.path === undefined ? undefined : join(home, setup.path);
  const execution = executionDetails(setup.execution, home, credential);
  if (!execution) throw new Error('Dynamic tool is no longer configured');
  const result = await execute(execution.executable, [...execution.args, ...setup.args], { ...env, ...execution.env }, options.cwd ?? process.cwd(),
    execution.timeoutMs, await agentGroup(options.agentHome ?? '/home/agent'));
  (options.stdout ?? process.stdout).write(result.stdout);
  (options.stderr ?? process.stderr).write(result.stderr);
  await restoreCredentialOwnership(home, setup.credentialPaths);
  return result.exitCode;
}

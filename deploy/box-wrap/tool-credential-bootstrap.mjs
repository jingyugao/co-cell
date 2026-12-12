import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { link, lstat, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolCredentialBootstrap as wire } from '../../protocol/tool-credential-bootstrap.mjs';
import { toolRuntimeBoxId } from '../../util/tool-runtime-identity.mjs';

const exec = promisify(execFile);
const marker = '.cocell-tool-credentials-v1';
const gitHelper = 'store --file "$HOME/.git-credentials"';

// Skip our dispatch wrapper for this lookup only. Keep PATH intact for child tools.
export function nativeExecutable(name) {
  for (const directory of (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':')) {
    if (resolve(directory) === '/var/lib/cellbox/shared/tools/current/bin') continue;
    const file = resolve(directory, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

async function readIdentity(signal) {
  const { stdout } = await exec('/opt/cellbox/bin/cellbox-container-agent',
    ['tool', 'cocell_tool', '@bootstrap-identity'], { timeout: 2000, maxBuffer: 4096, signal });
  return JSON.parse(stdout);
}

async function regularFile(path) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return info?.isFile() && (info.mode & 0o077) === 0;
}

async function installFile(path, bytes) {
  const temporary = path + '-' + randomUUID();
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    // Install only if the destination is still absent. A user file always wins.
    await link(temporary, path).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(temporary);
  }
  return regularFile(path);
}

async function responseFiles(response) {
  const maxBytes = 2 * Math.ceil(wire.maxFileBytes / 3) * 4 + 256;
  const reader = response.body?.getReader();
  const chunks = [];
  let length = 0;
  try {
    if (!reader) throw new Error('Missing bootstrap response');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) throw new Error('Bootstrap response too large');
      chunks.push(value);
    }
    const files = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid bootstrap response');
    return files;
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

async function fetchFiles(origin, boxId, token, signal, names) {
  /** @type {import('../../protocol/tool-credential-bootstrap.mjs').ToolCredentialBootstrapRequest} */
  const request = names.length === wire.files.length ? { boxId } : { boxId, files: names };
  const response = await fetch(new URL(wire.path, origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(request),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Bootstrap unavailable');
  }
  return responseFiles(response);
}

async function configureGit(home, signal) {
  const git = nativeExecutable('git');
  if (!git) throw new Error('Native Git unavailable');
  const options = { env: { ...process.env, HOME: home }, timeout: 2000, signal };
  const { stdout } = await exec(git, ['config', '--global', '--get-all', 'credential.helper'], options)
    .catch(error => { if (error.code === 1 && !error.stderr) return { stdout: '' }; throw error; });
  const helpers = stdout.trimEnd().split('\n');
  if (!helpers.includes(gitHelper) && !helpers.includes('store'))
    await exec(git, ['config', '--global', '--add', 'credential.helper', gitHelper], options);
}

// A successful response may omit credentials the operator hasn't provisioned yet.
const retryDelay = 60 * 60 * 1000;

async function readState(path) {
  if (!await regularFile(path)) return {};
  const data = await readFile(path, 'utf8');
  if (data.trim() === '1') return { '.git-credentials': 'ready', '.mylogin.cnf': 'ready' };
  try {
    const state = JSON.parse(data);
    if (state && wire.files.every(name => ['ready', 'missing', 'failed'].includes(state[name]))) return state;
  } catch { /* Rebuild a damaged marker from existing files. */ }
  return {};
}

async function saveState(path, state) {
  const temporary = path + '-' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function bootstrapToolCredentials({ home, assignedBoxId, signal, log, identity = readIdentity }) {
  try {
    const path = join(home, marker);
    const state = await readState(path);
    const pending = wire.files.filter(name => state[name] !== 'ready' &&
      !(state[name] === 'missing' && state.retryAt > Date.now()));
    if (!pending.length) return;
    const config = await identity(signal);
    if (config?.token === undefined) return;
    const boxId = toolRuntimeBoxId(config.boxId);
    const origin = new URL(config.url);
    if (!boxId || (assignedBoxId && assignedBoxId !== boxId) || !/^[a-f0-9]{64}$/.test(config.token) ||
        !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/')
      throw new Error('Invalid bootstrap identity');
    const needed = [];
    for (const name of pending) {
      if (!await regularFile(join(home, name))) needed.push(name);
    }
    const files = needed.length ? await fetchFiles(origin, boxId, config.token, signal, needed) : {};
    for (const name of pending) {
      try {
        if (needed.includes(name)) {
          if (!Object.hasOwn(files, name)) {
            state[name] = 'missing';
            state.retryAt = Date.now() + retryDelay;
            continue;
          }
          const value = files[name];
          if (typeof value !== 'string') throw new Error('Invalid credential payload');
          const bytes = Buffer.from(value, 'base64');
          if (!bytes.length || bytes.length > wire.maxFileBytes || bytes.toString('base64') !== value ||
              !await installFile(join(home, name), bytes)) throw new Error('Invalid credential file');
        }
        if (name === '.git-credentials') await configureGit(home, signal);
        state[name] = 'ready';
      } catch {
        state[name] = 'failed';
      }
    }
    if (!wire.files.some(name => state[name] === 'missing')) delete state.retryAt;
    await saveState(path, state);
    if (!signal.aborted && wire.files.some(name => state[name] !== 'ready'))
      log(`Credential bootstrap: git ${state['.git-credentials']}, mysql ${state['.mylogin.cnf']}`);
  } catch {
    if (!signal.aborted) log('Git/MySQL credential bootstrap unavailable');
  }
}

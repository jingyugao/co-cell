import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { access, link, lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { toolCredentialBootstrap as wire } from '../../protocol/tool-credential-bootstrap.mjs';
import { toolRuntimeBoxId } from '../../util/tool-runtime-identity.mjs';

const exec = promisify(execFile);
const marker = '.cocell-tool-credentials-v1';
const sshKey = '.ssh/id_ed25519';
const knownHosts = '.ssh/known_hosts';
const gitHosts = ['github.com', 'lab.yuebai.site'];
const githubEndpoint = '[ssh.github.com]:443';
const pinnedHosts = [...gitHosts, githubEndpoint];
const githubConfig = Buffer.from('Host github.com\n  HostName ssh.github.com\n  Port 443\n');
const fileMode = name => name === knownHosts ? 0o644 : 0o600;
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

async function prepareSSH(home) {
  const path = join(home, '.ssh');
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
}

async function regularFile(path, mode = 0o600) {
  const info = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return info?.isFile() && (info.mode & 0o777 & ~mode) === 0;
}

async function installFile(path, bytes, mode, validate) {
  const temporary = path + '-' + randomUUID();
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.chmod(mode);
      await file.sync();
    } finally {
      await file.close();
    }
    await validate?.(temporary);
    // Install only if the destination is still absent. A user file always wins.
    await link(temporary, path).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await unlink(temporary);
  }
  return regularFile(path, mode);
}

async function responseFiles(response) {
  const maxBytes = wire.files.length * Math.ceil(wire.maxFileBytes / 3) * 4 + 256;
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

async function ensureGitConfig(home, signal, key, value) {
  const git = nativeExecutable('git');
  if (!git) throw new Error('Native Git unavailable');
  const options = { env: { ...process.env, HOME: home }, timeout: 2000, signal };
  const { stdout } = await exec(git, ['config', '--global', '--get-all', key], options)
    .catch(error => { if (error.code === 1 && !error.stderr) return { stdout: '' }; throw error; });
  const values = stdout.trimEnd().split('\n');
  if (!values.includes(value) && !(key === 'credential.helper' && values.includes('store')))
    await exec(git, ['config', '--global', '--add', key, value], options);
}

async function checkKey(path, signal) {
  const keygen = nativeExecutable('ssh-keygen');
  if (!keygen) throw new Error('Native ssh-keygen unavailable');
  await exec(keygen, ['-y', '-P', '', '-f', path], { timeout: 2000, signal });
}

async function missingHosts(path, signal) {
  const keygen = nativeExecutable('ssh-keygen');
  if (!keygen) throw new Error('Native ssh-keygen unavailable');
  const missing = [];
  for (const host of pinnedHosts) {
    try {
      await exec(keygen, ['-F', host, '-f', path], { timeout: 2000, signal });
    } catch (error) {
      if (error.code !== 1 || error.stderr) throw error;
      missing.push(host);
    }
  }
  return missing;
}

// Preserve existing entries (including hashed names) and never replace a user's trust decision.
async function installHosts(path, bytes, signal) {
  const lines = bytes.toString('utf8').split('\n');
  const exists = await regularFile(path, 0o644);
  const missing = exists ? await missingHosts(path, signal) : pinnedHosts;
  if (!missing.length) return;
  // OpenSSH looks up the destination host and port after applying HostName.
  const github = lines.find(line => line.startsWith('github.com ssh-ed25519 '));
  if (github) lines.push(github.replace('github.com', githubEndpoint));
  const pins = missing.map(host => lines.find(line => line.startsWith(host + ' ssh-ed25519 ')));
  if (pins.some(pin => !pin)) throw new Error('Missing SSH host key');
  const content = pins.join('\n') + '\n';
  if (!exists) {
    if (!await installFile(path, Buffer.from(content), 0o644)) throw new Error('Unsafe known_hosts');
    return;
  }
  const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe known_hosts');
    const last = Buffer.alloc(1);
    if (info.size) await file.read(last, 0, 1, info.size - 1);
    await file.writeFile(info.size && last[0] !== 10 ? '\n' + content : content);
    await file.sync();
  } finally {
    await file.close();
  }
}

// A successful response may omit credentials the operator hasn't provisioned yet.
const retryDelay = 60 * 60 * 1000;

async function readState(path) {
  if (!await regularFile(path)) return {};
  const data = await readFile(path, 'utf8');
  if (data.trim() === '1') return { '.git-credentials': 'ready', '.mylogin.cnf': 'ready' };
  try {
    const state = JSON.parse(data);
    if (state && typeof state === 'object' && !Array.isArray(state) &&
        wire.files.every(name => !Object.hasOwn(state, name) || ['ready', 'missing', 'failed'].includes(state[name])))
      return state;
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
    // Recheck the alternate host pin once for Boxes provisioned before Git used native SSH.
    if (!state.gitSSHRoute && state[sshKey] === 'ready' && state[knownHosts] === 'ready')
      delete state[knownHosts];
    // Older markers used one deadline for Git and MySQL.
    const retryAt = Object.fromEntries(wire.files.filter(name => state[name] === 'missing')
      .map(name => [name, typeof state.retryAt === 'number' ? state.retryAt : state.retryAt?.[name]]));
    const pending = wire.files.filter(name => state[name] !== 'ready' && !(retryAt[name] > Date.now()));
    if (!pending.length) return;
    const config = await identity(signal);
    if (config?.token === undefined) return;
    const boxId = toolRuntimeBoxId(config.boxId);
    const origin = new URL(config.url);
    if (!boxId || (assignedBoxId && assignedBoxId !== boxId) || !/^[a-f0-9]{64}$/.test(config.token) ||
        !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/')
      throw new Error('Invalid bootstrap identity');
    const needed = [];
    const sshPending = pending.filter(name => name === sshKey || name === knownHosts);
    let sshSafe = true;
    if (sshPending.length) {
      try { await prepareSSH(home); } catch { sshSafe = false; }
    }
    const candidates = [];
    for (const name of pending) {
      delete retryAt[name];
      try {
        if (!sshSafe && sshPending.includes(name)) throw new Error('Unsafe SSH directory');
        const target = join(home, name);
        if (!await regularFile(target, fileMode(name)) ||
            (name === knownHosts && (await missingHosts(target, signal)).length)) needed.push(name);
        candidates.push(name);
      } catch {
        state[name] = 'failed';
      }
    }
    const files = needed.length ? await fetchFiles(origin, boxId, config.token, signal, needed) : {};
    for (const name of candidates) {
      try {
        if (needed.includes(name)) {
          if (!Object.hasOwn(files, name)) {
            state[name] = 'missing';
            retryAt[name] = Date.now() + retryDelay;
            continue;
          }
          const value = files[name];
          if (typeof value !== 'string') throw new Error('Invalid credential payload');
          const bytes = Buffer.from(value, 'base64');
          if (!bytes.length || bytes.length > wire.maxFileBytes || bytes.toString('base64') !== value)
            throw new Error('Invalid credential file');
          const target = join(home, name);
          if (name === knownHosts) await installHosts(target, bytes, signal);
          else if (!await installFile(target, bytes, fileMode(name), name === sshKey ? path => checkKey(path, signal) : undefined))
            throw new Error('Unsafe credential file');
        }
        if (name === '.git-credentials') await ensureGitConfig(home, signal, 'credential.helper', gitHelper);
        state[name] = 'ready';
      } catch {
        state[name] = 'failed';
      }
    }
    if (sshPending.length && state[sshKey] === 'ready' && state[knownHosts] === 'ready') {
      try {
        await access('/usr/bin/ssh', constants.X_OK);
        await checkKey(join(home, sshKey), signal);
        const sshConfig = join(home, '.ssh/config');
        if (!await regularFile(sshConfig, 0o644) && !await installFile(sshConfig, githubConfig, 0o600))
          throw new Error('Unsafe SSH config');
        await ensureGitConfig(home, signal, 'core.sshCommand', '/usr/bin/ssh');
        for (const host of gitHosts)
          await ensureGitConfig(home, signal, 'url.git@' + host + ':.insteadOf', 'https://' + host + '/');
        state.gitSSHRoute = true;
      } catch {
        state[sshKey] = 'failed';
      }
    }
    state.retryAt = Object.keys(retryAt).length ? retryAt : undefined;
    await saveState(path, state);
    if (!signal.aborted && wire.files.some(name => state[name] !== 'ready'))
      log(`Credential bootstrap: git ${state['.git-credentials']}, mysql ${state['.mylogin.cnf']}, ssh ${state[sshKey]}, known_hosts ${state[knownHosts]}`);
  } catch {
    if (!signal.aborted) log('Tool credential bootstrap unavailable');
  }
}

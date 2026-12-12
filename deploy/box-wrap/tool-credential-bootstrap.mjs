import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { toolCredentialBootstrap as wire } from '../../protocol/tool-credential-bootstrap.mjs';
import { toolRuntimeBoxId } from '../../util/tool-runtime-identity.mjs';

const exec = promisify(execFile);
const marker = '.cocell-tool-credentials-v1';
const gitHelper = 'store --file "$HOME/.git-credentials"';

export function nativeToolPath(path = process.env.PATH || '/usr/local/bin:/usr/bin:/bin') {
  return path.split(':').filter(directory => directory !== '/var/lib/cellbox/shared/tools/current/bin').join(':');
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

async function fetchFiles(origin, boxId, token, signal) {
  const response = await fetch(new URL(wire.path, origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ boxId }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Bootstrap unavailable');
  }
  return responseFiles(response);
}

async function configureGit(home, signal) {
  const options = { env: { ...process.env, HOME: home, PATH: nativeToolPath() }, timeout: 2000, signal };
  const { stdout } = await exec('git', ['config', '--global', '--get-all', 'credential.helper'], options)
    .catch(error => { if (error.code === 1 && !error.stderr) return { stdout: '' }; throw error; });
  const helpers = stdout.trimEnd().split('\n');
  if (!helpers.includes(gitHelper) && !helpers.includes('store'))
    await exec('git', ['config', '--global', '--add', 'credential.helper', gitHelper], options);
}

export async function bootstrapToolCredentials({ home, assignedBoxId, signal, log, identity = readIdentity }) {
  try {
    if (await regularFile(join(home, marker))) return;
    const config = await identity(signal);
    if (config?.token === undefined) return;
    const boxId = toolRuntimeBoxId(config.boxId);
    const origin = new URL(config.url);
    if (!boxId || (assignedBoxId && assignedBoxId !== boxId) || !/^[a-f0-9]{64}$/.test(config.token) ||
        !['http:', 'https:'].includes(origin.protocol) || origin.href !== origin.origin + '/')
      throw new Error('Invalid bootstrap identity');
    const installed = await Promise.all(wire.files.map(name => regularFile(join(home, name))));
    const files = installed.every(Boolean) ? {} : await fetchFiles(origin, boxId, config.token, signal);
    const ready = await Promise.allSettled(wire.files.map(async (name, index) => {
      const value = files[name];
      if (!installed[index]) {
        if (typeof value !== 'string') return false;
        const bytes = Buffer.from(value, 'base64');
        if (!bytes.length || bytes.length > wire.maxFileBytes || bytes.toString('base64') !== value ||
            !await installFile(join(home, name), bytes)) return false;
      }
      if (name === '.git-credentials') await configureGit(home, signal);
      return true;
    }));
    if (ready.every(result => result.status === 'fulfilled' && result.value) &&
        await installFile(join(home, marker), '1\n')) return;
    log('Git/MySQL credential bootstrap incomplete');
  } catch {
    if (!signal.aborted) log('Git/MySQL credential bootstrap unavailable');
  }
}

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClaudeModelSettings } from './acp/model-settings.mjs';

const release = dirname(fileURLToPath(import.meta.url));
const workspace = '/home/agent/workspace';
const home = '/home/agent';
const runtimeDirectory = home => join(home, '.cocell-agent-runtime');
const requiredMarker = assets => join(dirname(assets), 'runtime-installed');

async function exists(path) {
  return Boolean(await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  }));
}

export async function installAgentRuntime(raw, assets, home) {
  let runtime;
  try { runtime = JSON.parse(raw); } catch { throw new Error('Invalid Agent runtime configuration'); }
  const revision = basename(dirname(assets));
  if (runtime?.revision !== revision || !runtime?.harnesses || typeof runtime.harnesses !== 'object')
    throw new Error('Invalid Agent runtime configuration');
  const directory = runtimeDirectory(home);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error('Invalid Agent runtime directory');
  const target = join(directory, revision + '.json');
  const temporary = target + '-' + randomUUID();
  try {
    await writeFile(temporary, raw, { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
    await writeFile(requiredMarker(assets), '', { flag: 'wx', mode: 0o600 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await rm(temporary, { force: true });
  }
}

async function openRuntime(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) throw new Error('Agent runtime is missing');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 64 * 1024)
      throw new Error('Invalid Agent runtime file');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

export async function readAgentRuntime(agentHome = home, work = workspace) {
  const product = join(work, '.cocell');
  const assets = await readlink(join(product, 'agent-assets')).catch(error => {
    if (!['ENOENT', 'EINVAL'].includes(error.code)) throw error;
  });
  const revision = assets && basename(dirname(assets));
  if (revision && /^[a-f0-9]{64}$/.test(revision)
      && assets === join(product, 'agent-versions', revision, 'assets') && await exists(requiredMarker(assets))) {
    const runtime = await openRuntime(join(runtimeDirectory(agentHome), revision + '.json'));
    if (runtime.revision !== revision) throw new Error('Invalid Agent runtime revision');
    return runtime;
  }
}

function baseUrl(endpoint, suffix) {
  const url = new URL(endpoint);
  return url.origin + url.pathname.replace(/\/+$/, '').replace(suffix, '');
}

export function claudeEnvironment(entry) {
  const aliases = entry.claudeModelAliases;
  return {
    ANTHROPIC_BASE_URL: baseUrl(entry.endpoint, /(?:\/v1\/messages|\/messages|\/v1)+$/i),
    ANTHROPIC_MODEL: entry.model,
    ...(aliases?.haiku ? { ANTHROPIC_DEFAULT_HAIKU_MODEL: aliases.haiku } : {}),
    ...(aliases?.sonnet ? { ANTHROPIC_DEFAULT_SONNET_MODEL: aliases.sonnet } : {}),
    ...(aliases?.opus ? { ANTHROPIC_DEFAULT_OPUS_MODEL: aliases.opus } : {}),
    ...(entry.credential && entry.authMode !== 'bearer' ? { ANTHROPIC_API_KEY: entry.credential }
      : { ANTHROPIC_AUTH_TOKEN: entry.credential || 'cocell-anonymous' }),
  };
}

export function codexAgentArgs(entry, agentHome = home, args = []) {
  if (!entry) return [];
  const provider = entry.provider;
  const key = 'model_providers.' + provider;
  const beforeSeparator = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'));
  const selectsModel = beforeSeparator.some(arg => /^(?:--profile|--model)(?:=|$)/.test(arg) || /^-[pm](?:.|$)/.test(arg));
  const settings = { ...(!selectsModel && { model: entry.model }), model_provider: provider, [key + '.name']: provider,
    [key + '.base_url']: baseUrl(entry.endpoint, /(?:\/responses)+$/i),
    [key + '.wire_api']: 'responses', [key + '.supports_websockets']: false, [key + '.requires_openai_auth']: false,
    ...(entry.credential ? { [key + '.auth.command']: join(agentHome, '.cocell-harness/bin/node'),
      [key + '.auth.args']: [join(agentHome, '.cocell-harness/agent-cli.mjs'), 'codex-auth', provider] } : {}) };
  return Object.entries(settings).flatMap(([k, value]) => ['-c', k + '=' + JSON.stringify(value)]);
}

async function run(kind, args) {
  const config = await readAgentRuntime();
  const entry = config?.harnesses[kind === 'codex-auth' ? 'codex' : kind];
  if (kind === 'codex-auth') {
    // Refuse to send the new credential to an older thread's provider.
    if (!entry?.credential || args[0] !== entry.provider) throw new Error('Codex credential is unavailable');
    process.stdout.write(entry.credential + '\n');
    return;
  }
  if (!entry && config && !config.migrated && Object.keys(config.harnesses).length) throw new Error('This harness is disabled in the project Agent');
  const env = { ...process.env };
  let command;
  if (kind === 'codex') {
    command = join(release, 'codex/bin/codex');
    if (entry) {
      for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) delete env[name];
      delete env.OPENAI_BASE_URL;
      args = [...codexAgentArgs(entry, home, args), ...args];
    }
  } else if (kind === 'claude-code') {
    command = join(release, 'claude/claude');
    if (entry) {
      for (const name of Object.keys(env))
        if (name.startsWith('ANTHROPIC_') || name === 'CLAUDE_CODE_OAUTH_TOKEN') delete env[name];
      const configDirectory = join(workspace, '.cocell/claude');
      const model = await readClaudeModelSettings(configDirectory);
      Object.assign(env, claudeEnvironment(entry), model.env, {
        CLAUDE_CONFIG_DIR: configDirectory, ...(model.model && { ANTHROPIC_MODEL: model.model }),
      });
    }
  } else throw new Error('Invalid Harness executable');

  if (process.execve) process.execve(command, [command, ...args], env);
  const child = spawn(command, args, { env, stdio: 'inherit' });
  const relay = signal => child.kill(signal);
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, relay);
  try {
    const [code, signal] = await new Promise((resolvePromise, reject) => {
      child.once('error', reject);
      child.once('exit', (...result) => resolvePromise(result));
    });
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
  } finally {
    for (const signal of ['SIGTERM', 'SIGINT']) process.off(signal, relay);
  }
}

if (!import.meta.cocellBundle && process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  try {
    await run(process.argv[2], process.argv.slice(3));
  } catch {
    // Never include configuration or the child environment in an error.
    console.error('CoCell Agent CLI could not start. Check the project Agent configuration.');
    process.exitCode = 1;
  }
}

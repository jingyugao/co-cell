import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const exec = promisify(execFile);

export function extendModelCatalog(catalog, metadata) {
  assertPrivateObject(metadata, 'model metadata');
  const models = [...catalog.models];
  for (const [slug, settings] of Object.entries(metadata)) {
    assertPrivateObject(settings, 'model metadata entry');
    if (!slug.trim() || models.some(model => model.slug === slug)) throw new Error('model metadata must register a new model name');
    const { template, ...overrides } = settings;
    const source = catalog.models.find(model => model.slug === template);
    if (!source) throw new Error('model metadata template is not in the installed Codex catalog');
    const model = { ...structuredClone(source), ...overrides, slug, display_name: slug, description: 'Configured external coding model' };
    // Template capabilities do not imply that the external model is a GPT model.
    if (model.base_instructions) model.base_instructions = model.base_instructions.replace(/based on GPT-[\w.-]+/g, `using ${slug}`);
    if (model.model_messages?.instructions_template) model.model_messages.instructions_template = model.model_messages.instructions_template.replace(/based on GPT-[\w.-]+/g, `using ${slug}`);
    models.push(model);
  }
  return { ...catalog, models };
}

const DEFAULT_WORKSPACE = '/home/agent/workspace';
const SHARED_DIRECTORY = '/var/lib/cellbox/shared';
const APP_SERVER_URL = 'ws://127.0.0.1:4500';
const POLL_MS = 250;
const MAX_CONFIG_BYTES = 64 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = new Set(['HOME', 'PATH', 'PWD', 'CODEX_HOME', 'NODE_OPTIONS']);

function assertPrivateObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

export function parseConfig(raw) {
  let config;
  try { config = JSON.parse(raw); } catch { throw new Error('provisioning config is not valid JSON'); }
  assertPrivateObject(config, 'provisioning config');
  if (Object.keys(config).some(key => !['version', 'appServerArgs', 'env'].includes(key))) {
    throw new Error('provisioning config contains an unknown field');
  }
  if (config.version !== 1) throw new Error('unsupported provisioning config version');
  if (!Array.isArray(config.appServerArgs)) throw new Error('appServerArgs must be an array');
  if (config.appServerArgs.length > 128) throw new Error('too many App Server arguments');
  for (let i = 0; i < config.appServerArgs.length; i += 2) {
    const flag = config.appServerArgs[i];
    const value = config.appServerArgs[i + 1];
    if (!['-c', '--config', '--enable', '--disable'].includes(flag) ||
        typeof value !== 'string' || !value || value.includes('\0') || value.length > 8192) {
      throw new Error('appServerArgs must contain Codex config or feature flag/value pairs');
    }
  }
  assertPrivateObject(config.env, 'env');
  for (const [key, value] of Object.entries(config.env)) {
    if (!ENV_NAME.test(key) || RESERVED_ENV.has(key) || key.startsWith('CELLBOX_') ||
        key.startsWith('COCELL_LAUNCHER_') || typeof value !== 'string' || value.includes('\0') || value.length > 8192) {
      throw new Error(`invalid provisioning environment variable ${key}`);
    }
  }
  return config;
}

async function ensurePrivateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) {
    throw new Error(`runtime directory is not owned by the agent: ${path}`);
  }
  await chmod(path, 0o700);
}

async function readConfig(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('provisioning config must be a regular file');
    if (info.size > MAX_CONFIG_BYTES) throw new Error('provisioning config is too large');
    return parseConfig(await file.readFile({ encoding: 'utf8' }));
  } finally {
    await file.close();
  }
}

async function attachSharedFiles(codexHome, sharedDirectory, assets) {
  for (const name of ['AGENTS.md', 'docs']) {
    const destination = join(codexHome, name);
    const published = assets && join(assets, name);
    const configured = assets?.startsWith('/var/lib/cellbox/shared/agents/versions/');
    const source = configured ? published : published && await lstat(published).catch(err => { if (err.code !== 'ENOENT') throw err; })
      ? published : join(sharedDirectory, name);
    if (await readlink(destination).catch(error => {
      if (['ENOENT', 'EINVAL'].includes(error.code)) return null;
      throw error;
    }) === source) continue;
    // Old archives may contain copied snapshots. Replace them once locally.
    await rm(destination, { recursive: true, force: true });
    const temp = join(codexHome, `.shared-link-${randomUUID()}`);
    try {
      await symlink(source, temp);
      await rename(temp, destination);
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
}

async function removeLegacyProviderTokens(codexHome) {
  const file = join(codexHome, 'config.toml');
  const previous = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!previous?.includes('experimental_bearer_token')) return;
  let legacyProvider = false;
  const next = previous.split('\n').filter(line => {
    if (/^\s*\[/.test(line)) legacyProvider = /^\s*\[model_providers\.["']?cocell_direct_[a-f0-9]{64}["']?\]\s*(?:#.*)?$/.test(line);
    return !legacyProvider || !/^\s*experimental_bearer_token\s*=/.test(line);
  }).join('\n');
  if (next === previous) return;
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, next, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

async function attachCodexHome(agentHome, codexHome) {
  await mkdir(agentHome, { recursive: true });
  const destination = join(agentHome, '.codex');
  const info = await lstat(destination).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  // Keep history in the workspace archive; expose the standard ~/.codex path.
  // Never overwrite an image's real configuration directory or another user's link.
  if (info && (!info.isSymbolicLink() || info.uid !== process.getuid())) {
    throw new Error(`cannot link Codex home over existing configuration: ${destination}`);
  }
  if (info && await readlink(destination) === codexHome) return;
  const temporary = join(agentHome, `.codex-link-${randomUUID()}`);
  try {
    await symlink(codexHome, temporary);
    await rename(temporary, destination);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

function delay(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function waitForAppServer(signal) {
  while (!signal.aborted) {
    const ready = await new Promise(resolve => {
      const socket = new WebSocket(APP_SERVER_URL, { handshakeTimeout: 500, maxPayload: 64 * 1024, perMessageDeflate: false });
      const stop = () => socket.terminate();
      const timer = setTimeout(stop, 500);
      let initialized = false;
      socket.on('error', stop);
      socket.once('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        resolve(initialized);
      });
      socket.once('open', () => socket.send(JSON.stringify({ method: 'initialize', id: 1,
        params: { clientInfo: { name: 'cocell_harness_health', version: '1' } } })));
      socket.on('message', data => {
        try {
          const response = JSON.parse(data.toString());
          if (response.id !== 1) return;
          initialized = Boolean(response.result);
        } catch { /* A malformed response is not ready. */ }
        stop();
      });
      signal.addEventListener('abort', stop, { once: true });
    });
    if (ready) return;
    await delay(POLL_MS, signal);
  }
}

async function runCodex(config, { workspace, agentHome, codex, codexHome, sharedDirectory, signal, log, codexOverrides }) {
  // Keep image-provided language environments (PATH, VIRTUAL_ENV, etc.) while
  // withholding Cellbox control variables and Node process injection options.
  const imageEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('CELLBOX_') && !key.startsWith('COCELL_LAUNCHER_') && key !== 'NODE_OPTIONS'));
  // Keep the image's Node first for commands spawned by the App Server.
  const paths = (imageEnv.PATH || '/usr/local/bin:/usr/bin:/bin').split(':');
  const nodeDirectory = dirname(process.execPath);
  if (!paths.includes(nodeDirectory)) paths.push(nodeDirectory);
  const env = {
    ...imageEnv,
    PATH: paths.join(':'), HOME: agentHome, LANG: imageEnv.LANG || 'C.UTF-8',
    CODEX_HOME: codexHome, ...config.env,
  };
  // parseConfig rejects PATH overrides; keep the shared tools path at the
  // front as a final guard if this function receives config from another caller.
  env.PATH = [join(sharedDirectory, 'tools/current/bin'), env.PATH].filter(Boolean).join(':');
  // Cellbox is the Sandbox boundary; Codex must not start its nested Linux sandbox.
  const args = ['app-server', ...config.appServerArgs, ...codexOverrides, '-c', 'sandbox_mode="danger-full-access"',
    '--listen', APP_SERVER_URL];
  if (env.CODEX_MODEL_METADATA_JSON) {
    if (config.appServerArgs.some(value => /^\s*model_catalog_json\s*=/.test(value))) throw new Error('Use model metadata or an explicit model catalog, not both');
    let metadata;
    try { metadata = JSON.parse(env.CODEX_MODEL_METADATA_JSON); } catch { throw new Error('model metadata is not valid JSON'); }
    const { stdout } = await exec(codex, ['debug', 'models'], { env, cwd: workspace, signal, killSignal: 'SIGKILL',
      timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    const catalog = extendModelCatalog(JSON.parse(stdout), metadata);
    const destination = join(codexHome, '.cocell-models.json');
    const temporary = join(codexHome, `.models-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(catalog), { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    args.push('-c', `model_catalog_json=${JSON.stringify(destination)}`);
    delete env.CODEX_MODEL_METADATA_JSON;
  }
  if (signal.aborted) return 0;
  log('provisioning accepted; starting Codex App Server on 127.0.0.1:4500');
  return new Promise((resolve, reject) => {
    // Native diagnostics can include provider settings or model credentials.
    const child = spawn(codex, args, { cwd: workspace, env, stdio: 'ignore' });
    let stopped = false;
    let killTimer;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill('SIGTERM');
      // Cellbox gives the workload process group three seconds to stop.
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
      killTimer.unref();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', error => {
      signal.removeEventListener('abort', stop);
      clearTimeout(killTimer);
      reject(new Error(`cannot start Codex App Server: ${error.code ?? 'unknown error'}`));
    });
    child.once('exit', (code, childSignal) => {
      signal.removeEventListener('abort', stop);
      clearTimeout(killTimer);
      log(`Codex App Server exited (code ${code ?? 'none'}, signal ${childSignal ?? 'none'})`);
      resolve(signal.aborted ? 0 : (code || 1));
    });
  });
}

export async function startLauncher({ workspace = DEFAULT_WORKSPACE, codex, codexOverrides = [],
  agentHome = '/home/agent', sharedDirectory = SHARED_DIRECTORY,
  assets, pollMs = POLL_MS, signal, acpHost, connector, requireAcp = false,
  log = message => console.error(`cocell launcher: ${message}`) } = {}) {
  if (!signal) throw new Error('an AbortSignal is required');
  const cocellDir = join(workspace, '.cocell');
  const codexHome = join(cocellDir, 'codex');
  await ensurePrivateDirectory(cocellDir);
  await ensurePrivateDirectory(codexHome);
  await removeLegacyProviderTokens(codexHome);
  await attachSharedFiles(codexHome, sharedDirectory, assets);
  await attachCodexHome(agentHome, codexHome);
  const configPath = join(sharedDirectory, 'runtime', 'config.json');
  log('reading shared startup config');
  while (!signal.aborted) {
    const config = await readConfig(configPath);
    if (config) {
      let host;
      const lifetime = new AbortController();
      const running = AbortSignal.any([signal, lifetime.signal]);
      if (acpHost) {
        try { host = await acpHost({ workspace, agentHome, sharedDirectory, signal: running }); }
        catch {
          if (signal.aborted) return 0;
          log('Claude ACP host unavailable');
          if (requireAcp) return 1;
        }
      }
      const app = runCodex(config, { workspace, agentHome, codex, codexHome, sharedDirectory, signal: running, log, codexOverrides })
        .catch(error => {
          if (signal.aborted && error.name === 'AbortError') return 0;
          throw error;
        });
      const connection = Promise.resolve().then(() => {
        if (!running.aborted) return connector?.({ sharedDirectory, signal: running, log });
      });
      try { return await Promise.race([app, connection.then(() => app)]); }
      finally {
        lifetime.abort();
        await Promise.allSettled([app, connection]);
        await host?.close();
      }
    }
    await delay(pollMs, signal);
  }
  return 0;
}

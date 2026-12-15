import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWorkingDirectory } from '../../util/tool-working-directory.mjs';

import { bootstrapToolCredentials, nativeExecutable } from './tool-credential-bootstrap.mjs';

const [name, ...input] = process.argv.slice(2);
function readCatalog() {
  try {
    const catalog = JSON.parse(readFileSync('/var/lib/cellbox/shared/tools/current/catalog.json', 'utf8'));
    const tools = Array.isArray(catalog) ? catalog : catalog.tools;
    return Array.isArray(tools) ? tools : [];
  } catch { return []; /* A catalog is created when dynamic tools are first published. */ }
}
const builtin = name === 'help' ? input[0] : name;
if (builtin === 'serve') {
  const skipBootstrap = input.length === 1 && input[0] === '--skip-tool-credential-bootstrap';
  const usage = 'Usage: co-cell serve [--skip-tool-credential-bootstrap]';
  if (name === 'help' || input.length === 1 && ['--help', '-h'].includes(input[0])) {
    console.log(usage + '\nStart the CoCell Harness. Skip bootstrap only when the entrypoint manages credentials.');
  } else if (input.length && !skipBootstrap) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    try {
      const { runHarness } = await import(process.env.COCELL_HARNESS_BIN ? '../../harness-entry.mjs' : './harness-entry.mjs');
      const { runBoxConnector, hasBoxConnector, readBoxCredential } = await import('./cellbox-connector.mjs');
      process.exitCode = await runHarness({ runBoxConnector, hasBoxConnector, readBoxCredential,
        bootstrapToolCredentials: skipBootstrap ? async () => {} : bootstrapToolCredentials });
    } catch {
      // Startup errors may include native arguments, provider settings or credentials.
      console.error('co-cell serve: Harness startup or shutdown failed');
      process.exitCode = 1;
    }
  }
} else if (builtin === 'git' || builtin === 'mysql') {
  const executable = nativeExecutable(builtin);
  const result = executable
    ? spawnSync(executable, name === 'help' ? ['--help'] : input, { stdio: 'inherit' })
    : { error: { code: 'ENOENT' } };
  if (result.error) console.error(`Native ${builtin} is unavailable: ${result.error.code}`);
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.status ?? 1;
} else if (builtin === 'api' || builtin === 'project' || builtin === 'codex-worker') {
  try {
    const args = name === 'help' ? ['--help'] : input;
    if (builtin === 'api') {
      const { runResourceCommand } = await import('./api-resource-client.mjs');
      await runResourceCommand(args);
    } else if (builtin === 'project') {
      const { runSandboxProjectCommand } = await import('./project-cli.mjs');
      await runSandboxProjectCommand(args);
    } else {
      const { runCoordinatorCodex } = await import('./coordinator-codex.mjs');
      await runCoordinatorCodex(args);
    }
  }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  const tool = name === 'help' ? input[0] : name;
  const entry = tool && readCatalog().find(item => item?.name === tool);
  if (entry && (entry.httpResource === tool || (entry.managed && name !== 'help'))) {
    try {
      const { runHttpTool, runManagedTool } = await import('./api-resource-client.mjs');
      const git = ['glab', 'glab-http'].includes(tool) ? nativeExecutable('git') : undefined;
      if (entry.httpResource === tool) await runHttpTool(tool, name === 'help' ? ['--help'] : input, git);
      else if (!await runManagedTool(tool, input, git)) runDynamicTool(name, input);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  } else runDynamicTool(name, input);
}

function runDynamicTool(name, input) {
  if (!name || ['--help', '-h', 'help'].includes(name)) {
    const tools = readCatalog();
    if (name === 'help' && input[0]) {
      const item = tools.find(value => value?.name === input[0]);
      if (!item) {
        console.error(`Unknown CoCell tool: ${input[0]}`);
        process.exit(2);
      }
      console.log(`${item.name}${item.description ? ` — ${item.description}` : ''}`);
      if (item.instructions) console.log(item.instructions);
    } else {
      console.log('Usage: co-cell <tool> [args...]');
      console.log('       co-cell tool list');
      console.log('       co-cell api --help');
      console.log('       co-cell project --help');
      console.log('       co-cell codex-worker --help');
      console.log('       co-cell serve');
      console.log('       co-cell help <tool>');
      if (tools.length) console.log(`Available tools: ${tools.map(item => item.name).filter(Boolean).join(', ')}`);
    }
    return;
  }
  const list = name === 'tool' && input.length === 1 && input[0] === 'list';
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name)) {
    console.error('Invalid CoCell tool name');
    process.exit(2);
  }
  let args;
  try { args = list ? ['@catalog'] : [name, ...encodeWorkingDirectory(input, process.cwd())]; }
  catch (error) { console.error(error.message); process.exit(2); }
  if (args.length > 32 || args.some(arg => Buffer.byteLength(arg) > 8192) ||
      args.reduce((bytes, arg) => bytes + Buffer.byteLength(arg), 0) > 8192) {
    console.error('Tool arguments exceed the Cellbox limit');
    process.exit(2);
  }
  let inputDirectory;
  try {
    // Cellbox's tool RPC transfers arguments, so materialize glab's stdin in
    // the shared Sandbox filesystem before crossing that boundary.
    if (name === 'glab' && input[0] === 'api') {
      let inputIndex = -1;
      for (let index = 1; index < input.length; index++) {
        if (input[index] === '--') break;
        if (input[index] === '--input' && index + 1 < input.length) inputIndex = ++index;
        else if (input[index].startsWith('--input=')) inputIndex = index;
      }
      if (inputIndex >= 0 && (input[inputIndex] === '-' || input[inputIndex] === '--input=-')) {
        inputDirectory = mkdtempSync('/tmp/cocell-glab-input-');
        const path = join(inputDirectory, 'body');
        const file = openSync(path, 'wx', 0o600);
        try {
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let size = 0, count;
          while ((count = readSync(0, buffer, 0, buffer.length, null)) > 0) {
            size += count;
            if (size > 16 * 1024 * 1024) throw new Error('Glab input exceeds 16 MiB');
            for (let offset = 0; offset < count;) offset += writeSync(file, buffer, offset, count - offset);
          }
        } finally { closeSync(file); }
        const rewritten = [...input];
        rewritten[inputIndex] = input[inputIndex] === '-' ? path : `--input=${path}`;
        args = [name, ...encodeWorkingDirectory(rewritten, process.cwd())];
      }
    }
    if (args.length > 32 || args.some(arg => Buffer.byteLength(arg) > 8192) ||
        args.reduce((bytes, arg) => bytes + Buffer.byteLength(arg), 0) > 8192) {
      console.error('Tool arguments exceed the Cellbox limit');
      process.exitCode = 2;
      return;
    }
    const result = spawnSync('/opt/cellbox/bin/cellbox-container-agent', ['tool', 'cocell_tool', ...args], { stdio: 'inherit' });
    if (result.error) console.error(`Cellbox tool unavailable: ${result.error.message}`);
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    if (inputDirectory) rmSync(inputDirectory, { recursive: true, force: true });
  }
}

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { encodeWorkingDirectory } from '../../util/tool-working-directory.mjs';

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
  if (name === 'help' || input.length === 1 && ['--help', '-h'].includes(input[0])) {
    console.log('Usage: co-cell serve\nStart the CoCell Harness in a Cellbox workload.');
  } else if (input.length) {
    console.error('Usage: co-cell serve');
    process.exitCode = 2;
  } else {
    try {
      const { runHarness } = await import(process.env.COCELL_HARNESS_BIN ? '../../harness-entry.mjs' : './harness-entry.mjs');
      const { runBoxConnector, hasBoxConnector, readBoxCredential } = await import('./cellbox-connector.mjs');
      process.exitCode = await runHarness({ runBoxConnector, hasBoxConnector, readBoxCredential });
    } catch {
      // Startup errors may include native arguments, provider settings or credentials.
      console.error('co-cell serve: Harness startup or shutdown failed');
      process.exitCode = 1;
    }
  }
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
} else runDynamicTool(name, input);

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
  const result = spawnSync('/opt/cellbox/bin/cellbox-container-agent', ['tool', 'cocell_tool', ...args], { stdio: 'inherit' });
  if (result.error) console.error(`Cellbox tool unavailable: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

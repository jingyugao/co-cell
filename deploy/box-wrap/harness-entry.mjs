// This entry ships inside an immutable harness release alongside its native tools.
import { installReleaseShell } from './release-shell.mjs';
import { attachReleaseSkills } from './release-skills.mjs';
import { readlink, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startLauncher } from './launcher.mjs';
import { codexAgentArgs, readAgentRuntime } from './agent-cli.mjs';
import { startAcpHost } from './acp/host.mjs';
import { runBoxConnector } from './product/cocell/cellbox-connector.mjs';

const native = path => fileURLToPath(new URL(path, import.meta.url));
const release = native('.').replace(/\/$/, '');
const home = '/home/agent';
const workspace = '/home/agent/workspace';
const shutdown = new AbortController();
process.once('SIGTERM', () => shutdown.abort());
process.once('SIGINT', () => shutdown.abort());
// A previously configured Box can restart its Harness before the next project lifecycle hook.
const selected = await readlink('/home/agent/workspace/.cocell/agent-assets').catch(error => {
  if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
});
const installedAgent = /^\/home\/agent\/workspace\/\.cocell\/agent-versions\/[a-f0-9]{64}\/assets$/;
const assets = selected && (installedAgent.test(selected) || /^\/var\/lib\/cellbox\/shared\/agents\/versions\/[0-9a-f]{64}\/assets$/.test(selected))
  && (await stat(selected).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.isDirectory()
  ? selected : native('./assets');
const runtime = await readAgentRuntime(home, workspace);
const harnesses = runtime?.revision ? runtime.harnesses : undefined;
await installReleaseShell(home, release);
await attachReleaseSkills({ release, assets, home, workspace });
process.exitCode = await startLauncher({
  assets,
  signal: shutdown.signal,
  connector: options => runBoxConnector({ ...options, boxId: process.env.CELLBOX_BOX_ID }),
  codexOverrides: codexAgentArgs(harnesses?.codex),
  codex: native('./codex/bin/codex'),
  acpHost: options => startAcpHost({ ...options, command: native('./claude/claude-agent-acp'), claude: native('./claude/claude'),
    agentModel: harnesses?.['claude-code'] }),
});

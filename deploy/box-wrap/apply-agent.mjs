// Runs as the project agent. File contents are never executed during installation.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachReleaseSkills } from './release-skills.mjs';
import { installAgentRuntime } from './agent-cli.mjs';

if (process.argv.length === 3 && process.argv[2] === '--supports-cold-agent-install') process.exit(0);

const [assets, workspace, home] = process.argv.slice(2);
const product = join(workspace, '.cocell');
const revision = basename(dirname(assets));
if (!/^[a-f0-9]{64}$/.test(revision) || assets !== join(product, 'agent-versions', revision, 'assets') ||
    !(await stat(assets)).isDirectory()) throw Error('Invalid Agent assets');

async function linkTo(dest, source, replaceDirectory = false) {
  const existing = await lstat(dest).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing?.isSymbolicLink() && await readlink(dest) === source) return;
  if (existing?.isDirectory() && replaceDirectory) await rm(dest, { recursive: true });
  const temporary = dest + '.agent-' + randomUUID();
  try {
    await symlink(source, temporary);
    await rename(temporary, dest);
  } finally {
    await rm(temporary, { force: true });
  }
}

const chunks = [];
for (let index = 0; process.env['COCELL_AGENT_RUNTIME_' + index]; index++) {
  const key = 'COCELL_AGENT_RUNTIME_' + index;
  chunks.push(process.env[key]);
  delete process.env[key];
}
if (!chunks.length) throw Error('Missing Agent runtime configuration');
await installAgentRuntime(Buffer.from(chunks.join(''), 'base64').toString('utf8'), assets, home);
for (const [harness, instructions] of [['codex', 'AGENTS.md'], ['claude', 'CLAUDE.md']]) {
  const dest = join(product, harness);
  await mkdir(dest, { recursive: true, mode: 0o700 });
  await linkTo(join(dest, instructions), join(assets, 'AGENTS.md'));
  await linkTo(join(dest, 'docs'), join(assets, 'docs'), true);
}
await attachReleaseSkills({ release: dirname(fileURLToPath(import.meta.url)), assets, home, workspace });
await linkTo(join(product, 'agent-assets'), assets);

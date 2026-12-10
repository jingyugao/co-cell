import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { SandboxHandle } from '@co-cell/sandbox';
import type { AgentProfiles } from '../../backend/shared-files/agent-profiles.js';
import type { AgentHarnessCredentials } from '../../backend/shared-files/agent-harnesses.js';
import { AgentRuntime } from '../../backend/shared-files/agent-runtime.js';

const exec = promisify(execFile);

/** Exercise the cold-binding adapter on a local read-only mount, without starting a Box or model. */
export async function verifyBuiltBox(shared: string, profiles: AgentProfiles, credentials: AgentHarnessCredentials, releaseId: string,
  configs: { codexConfig: string; claudeSettings: string; codexHooks?: string }) {
  const profile = await profiles.get(releaseId);
  const harnessRevision = profile.release!.harnessRevision;
  const runtime = new AgentRuntime(profiles, async () => releaseId, '/usr/bin/node', credentials);
  const boxId = 'fixture-release-box';
  await assert.rejects(runtime.selectForBox(shared, 'incompatible', 'project', 'f'.repeat(64)), /镜像模板/);
  assert.equal(await runtime.selectForBox(shared, boxId, 'project'), harnessRevision);
  assert.equal((await readFile(join(shared, 'harness/boxes', boxId), 'utf8')).trim(), harnessRevision);
  await assert.rejects(runtime.upgradeSelection(boxId, 'e'.repeat(64)), /已固定/);
  const home = await mkdtemp(join(tmpdir(), 'agent-builder-home-'));
  try {
    await mkdir(join(home, 'workspace'));
    const guestShared = '/var/lib/cellbox/shared';
    const mounts = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
      '--tmpfs', '/tmp', '--ro-bind', shared, guestShared, '--bind', home, '/home/agent', '--chdir', '/home/agent/workspace', '--clearenv',
      '--setenv', 'HOME', '/home/agent', '--setenv', 'PATH', '/usr/bin:/bin'];
    const written: string[] = [];
    const handle = { sandboxId: boxId, commands: {
      async run(command: string, options: { signal?: AbortSignal; timeoutMs?: number; envs?: Record<string, string> } = {}) {
        assert.doesNotMatch(command, /\b(?:claude plugin install|cocell skill install|curl |wget |git clone)/);
        const environment = Object.entries(options.envs ?? {}).flatMap(([name, value]) => ['--setenv', name, value]);
        const output = await exec('bwrap', [...mounts, ...environment, '/bin/sh', '-c', command], { timeout: options.timeoutMs, signal: options.signal });
        return { ...output, exitCode: 0 };
      },
    }, files: {
      async write(path: string, bytes: ArrayBuffer) {
        assert.match(path, /^\/home\/agent\/workspace\/\.cocell\/agent-versions\/[0-9a-f]{64}\.[0-9a-f-]+\/assets\/models\.json$/);
        written.push('models.json');
        await writeFile(join(home, relative('/home/agent', path)), Buffer.from(bytes));
      },
    } };
    assert.equal(await runtime.install(handle as unknown as SandboxHandle, 'project', AbortSignal.timeout(30_000)), profile.revision);
    assert.deepEqual(written, ['models.json']);
    assert.equal(await readFile(join(home, 'workspace/.cocell/codex/config.toml'), 'utf8'), configs.codexConfig);
    const assets = join(shared, 'harness/versions', harnessRevision, 'assets');
    const hasNative = await stat(join(assets, 'native')).then(info => info.isDirectory(), () => false);
    for (const name of ['sol', 'terra']) {
      const filename = name + '.config.toml';
      const source = await readFile(join(assets, hasNative ? 'native' : 'draft', 'codex', filename), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return readFile(join(assets, 'codex-profiles', filename), 'utf8');
      });
      assert.equal(await readFile(join(home, 'workspace/.cocell/codex', filename), 'utf8'), source);
    }
    assert.equal(await readFile(join(home, 'workspace/.cocell/claude/settings.json'), 'utf8'), configs.claudeSettings);
    const rulesPath = '/home/agent/workspace/.cocell/codex/AGENTS.md';
    const released = `${guestShared}/harness/versions/${harnessRevision}/assets`;
    const inspect = (args: string[]) => exec('bwrap', [...mounts, ...args]);
    if (configs.codexHooks !== undefined) {
      assert.equal(await readFile(join(home, 'workspace/.cocell/codex/hooks.json'), 'utf8'), configs.codexHooks);
      const root = released.slice(0, -'/assets'.length);
      await inspect([root + '/bin/node', '--input-type=module', '-e',
        `import { installReleaseShell } from '${root}/release-shell.mjs'; await installReleaseShell('/home/agent', '${root}');`]);
      const manifest = JSON.parse(await readFile(join(shared, 'harness/versions', harnessRevision, 'agent.yaml'), 'utf8'));
      if (manifest.spec.cmd?.[0] === 'co-cell') {
        assert.deepEqual(manifest.spec.cmd, ['co-cell', 'serve']);
        const entry = await inspect([root + '/co-cell', 'serve', '--help']);
        const shell = await inspect(['/bin/sh', '-c', '. "$HOME/.cocell-release-path"; co-cell serve --help']);
        assert.match(entry.stdout, /^Usage: co-cell serve/);
        assert.equal(shell.stdout, entry.stdout);
      }
      assert.equal((await inspect(['/bin/sh', '-c', '. "$HOME/.cocell-release-path"; example-greet'])).stdout.trim(),
        'Hello from the business module');
      const { stdout } = await inspect(['/usr/bin/env', 'CODEX_HOME=/home/agent/workspace/.cocell/codex',
        root + '/codex/bin/codex', 'plugin', 'list', '--marketplace', 'cocell-module-team', '--json']);
      const plugin = JSON.parse(stdout).installed.find((entry: { pluginId: string }) =>
        entry.pluginId === 'example-business@cocell-module-team');
      assert.equal(plugin?.enabled, true);
    }
    assert.equal((await inspect(['/usr/bin/readlink', '-f', rulesPath])).stdout.trim(), released + '/AGENTS.md');
    await inspect(['/usr/bin/test', '!', '-w', rulesPath]);
    for (const skill of await readdir(join(shared, 'harness/versions', harnessRevision, 'assets/skills'))) {
      const entry = '/home/agent/.agents/skills/' + skill + '/SKILL.md';
      assert.equal((await inspect(['/usr/bin/readlink', '-f', entry])).stdout.trim(), `${released}/skills/${skill}/SKILL.md`);
    }
    const codex = `${guestShared}/harness/versions/${harnessRevision}/codex/bin/codex`;
    const { stdout: features } = await inspect([codex, 'features', 'list', '-c', 'features.multi_agent=true', '-c', 'features.multi_agent_v2=true']);
    const flags = new Map(features.trim().split('\n').map(line => {
      const fields = line.trim().split(/\s+/);
      return [fields[0], fields.at(-1)] as const;
    }));
    for (const flag of ['multi_agent', 'multi_agent_v2']) assert.equal(flags.get(flag), 'false', flag);
    const installed = (await runtime.projectRuntime('project', boxId)).runtime;
    for (const kind of ['codex', 'claude-code'] as const) assert.equal(installed?.harnesses[kind]?.model, profile.harnesses?.[kind]?.model);
    assert.equal(await runtime.install(handle as unknown as SandboxHandle, 'project', AbortSignal.timeout(1_000)), profile.revision);
    assert.equal(written.length, 1);
  } finally { await rm(home, { force: true, recursive: true }); }
}

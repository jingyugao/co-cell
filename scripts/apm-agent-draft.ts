// pnpm exec tsx scripts/apm-agent-draft.ts APM_DIST PROJECT LOCK_SHA256 DRAFT_JSON > request.json
// APM_DIST is the trusted, unpacked Linux distribution. Pin the lock hash independently.
// Pass an existing GET /api/agent-builder/drafts/:id response. To preserve its model channels,
// PUT the output { files } with expectedVersion from that response to the same draft.
// POST /api/agent-builder/drafts/:id/builds with expectedVersion from the PUT response.
// Only local vendor/<name>/skills/<name>/SKILL.md dependencies are supported.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { draftDigest, draftFilesInput, draftMetadata, freezeDraftFiles } from '../backend/agent-builder/drafts.js';
import { parseAgentfile } from '../util/agentfile.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const yaml = (bytes: string) => parse(bytes, { maxAliasCount: 0, logLevel: 'silent', prettyErrors: false });
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const frontmatter = (text: string) => {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? yaml(match[1]) : undefined;
};
const manifest = z.object({
  name: slug, version: z.string(), description: z.string().optional(),
  targets: z.array(z.enum(['claude', 'codex'])).length(2).refine(t => t[0] !== t[1]),
  dependencies: z.object({}).strict().optional(),
}).strict();
const lockSchema = z.object({
  lockfile_version: z.literal('4'), apm_version: z.literal('0.40.1'),
  dependencies: z.array(z.object({
    source: z.literal('local'), package_type: z.literal('skill_bundle'), name: slug,
    local_path: z.string(), deployed_file_hashes: z.record(z.string(), z.string()),
  })).min(1).max(64),
});

function read(root: string, path: string) {
  const file = join(root, path);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || realpathSync('/proc/self/fd/' + fd) !== file)
      throw new Error('Invalid input file: ' + path);
    const data = readFileSync(fd);
    if (!data.equals(Buffer.from(data.toString()))) throw new Error('Expected UTF-8: ' + path);
    return data;
  } finally { closeSync(fd); }
}

function apm(dist: string, stage: string, ...args: string[]) {
  const result = spawnSync('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-all', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', dist, '/tool', '--bind', stage, '/work', '--chdir', '/work',
    '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'APM_DISABLE_TELEMETRY', '1',
    '--', '/tool/apm', ...args,
  ], { env: {}, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Offline apm ' + args.join(' ') + ' failed (exit ' + result.status + ')');
  return result.stdout.toString();
}

function prepare(stage: string) {
  const [tool, project, pin, input] = process.argv.slice(2);
  if (process.argv.length !== 6) throw new Error('Expected APM_DIST PROJECT LOCK_SHA256 DRAFT_JSON');
  const root = realpathSync(project);
  const files = draftFilesInput.parse(JSON.parse(readFileSync(input, 'utf8')).files);
  freezeDraftFiles(files);
  const draft = draftMetadata(files);
  if (!Object.keys(draft.models).length || (draft.multiAgent && !draft.models.codex))
    throw new Error('Select at least one model in agent.yaml. Multi-agent requires Codex.');
  if (draft.build?.mode === 'docker' || parseAgentfile(files.Agentfile ?? '').steps.some(s => s.kind === 'skill'))
    throw new Error('Use a file draft without Docker or additional Skill install steps');
  const reserved = new Set(['co-cell']);
  for (const [path, content] of Object.entries(files)) {
    const [directory, name, entry, rest] = path.toLowerCase().split('/');
    if (directory !== 'skills') continue;
    reserved.add(name);
    if (entry === 'skill.md' && !rest) {
      const declared = frontmatter(content)?.name;
      if (typeof declared === 'string') reserved.add(declared.trim().toLowerCase());
    }
  }
  const snapshot = (path: string) => {
    const data = read(root, path);
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
    return data;
  };
  const lock = snapshot('apm.lock.yaml');
  if (sha(lock) !== pin) throw new Error('APM lock digest mismatch');
  const { dependencies } = lockSchema.parse(yaml(lock.toString()));
  const source = manifest.extend({ dependencies: z.object({ apm: z.array(z.string()) }).strict() })
    .parse(yaml(snapshot('apm.yml').toString()));
  const paths = new Set(source.dependencies.apm);
  if (paths.size !== dependencies.length || paths.size !== source.dependencies.apm.length)
    throw new Error('Expected unique local dependencies matching the lock');

  // Only the allowlisted snapshot enters the installer. No host config, hooks or project scripts.
  for (const { name, local_path } of dependencies) {
    if (local_path !== './vendor/' + name || !paths.delete(local_path)) throw new Error('Invalid local dependency');
    const prefix = 'skills/' + name + '/';
    if (reserved.has(name)) throw new Error('Reserved or conflicting Skill: ' + name);
    const base = 'vendor/' + name;
    for (const [path, allowed] of [
      [base, ['apm.yml', 'skills']], [base + '/skills', [name]], [base + '/skills/' + name, ['SKILL.md']],
    ] as const) {
      const dir = join(root, path);
      if (realpathSync(dir) !== dir || readdirSync(dir).sort().join('/') !== allowed.join('/'))
        throw new Error('Only pure Skill packages are supported: ' + path);
    }
    const pkg = manifest.parse(yaml(snapshot(base + '/apm.yml').toString()));
    const skill = snapshot(base + '/' + prefix + 'SKILL.md').toString();
    if (pkg.name !== name) throw new Error('Invalid Skill package: ' + name);
    z.object({ name: z.literal(name), description: z.string().trim().min(1) }).strict().parse(frontmatter(skill));
    files[prefix + 'SKILL.md'] = skill;
  }
  const frozen = freezeDraftFiles(files);
  const dist = realpathSync(tool);
  if (!/\bversion 0\.40\.1(?:\s|$)/.test(apm(dist, stage, '--version'))) throw new Error('Expected APM 0.40.1');
  apm(dist, stage, 'install', '--frozen');
  if (!lock.equals(read(stage, 'apm.lock.yaml'))) throw new Error('APM rewrote the lock');
  for (const { name, deployed_file_hashes: hashes } of dependencies) {
    const path = 'skills/' + name + '/SKILL.md';
    for (const client of ['.agents', '.claude']) {
      const target = client + '/' + path;
      const bytes = read(stage, target);
      if (hashes[target] !== 'sha256:' + sha(bytes) || !bytes.equals(Buffer.from(files[path])))
        throw new Error('Installed Skill differs from locked input: ' + target);
    }
  }
  console.error(JSON.stringify({ lockSha256: pin, draftDigest: draftDigest(frozen) }));
  console.log('{"files":' + frozen.toString() + '}');
}

const stage = mkdtempSync(join(tmpdir(), 'apm-agent-'));
try { prepare(stage); }
catch (error) {
  console.error(error instanceof Error ? error.message : 'Unable to prepare draft');
  process.exitCode = 1;
} finally { rmSync(stage, { recursive: true, force: true }); }

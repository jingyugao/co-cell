import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || major === 22 && minor < 18) fail('CoCell requires Node.js 22.18+.');
const mode = process.argv[2];
if (process.argv.length > 3 || mode !== undefined && !['--cli-only', '--apm'].includes(mode))
  fail('Usage: sh skill/install.sh [--cli-only | --apm]');

const home = process.env.HOME || fail('Set HOME first.');
const state = join(home, '.local/share/cocell');
const receipt = join(state, 'install.json');
const cli = join(home, '.local/bin/cocell');
const bundle = join(import.meta.dirname, '../dist/cocell.mjs');
const source = join(import.meta.dirname, 'SKILL.md');
const claude = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'skills/co-cell');
const agents = join(home, '.agents/skills/co-cell');
const pkg = join(state, 'apm/co-cell');
const info = path => lstatSync(path, { throwIfNoEntry: false });
const refuse = path => fail('Unmanaged or modified install at ' + path + '. Back it up and move it aside, or uninstall the old APM package first.');

// Bind receipts to the installed file too. After uninstall, a new manual copy
// with identical bytes must not be adopted by APM and deleted on uninstall.
function fingerprint(path) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile()) refuse(path);
  return createHash('sha256').update([file.dev, file.ino, file.birthtimeNs].join(':')).update(readFileSync(path)).digest('hex');
}

if (info(state) && !info(state).isDirectory()) refuse(state);
if (info(receipt) && !info(receipt).isFile()) refuse(receipt);
const previous = info(receipt) ? JSON.parse(readFileSync(receipt, 'utf8')) : { format: 'cocell-install-v1', files: {} };
if (previous?.format !== 'cocell-install-v1' || !previous.files || typeof previous.files !== 'object' || Array.isArray(previous.files)) refuse(receipt);
const installed = previous.files;
function check(path, owner) {
  if (info(path) && (installed[path]?.owner !== owner || installed[path].hash !== fingerprint(path))) refuse(path);
}
function directory(path, allowed) {
  if (info(path) && (!info(path).isDirectory() || readdirSync(path).some(name => !allowed.includes(name)))) refuse(path);
}
function checkSkill(path, owner) {
  directory(path, ['SKILL.md']);
  const file = join(path, 'SKILL.md');
  if (info(path) && !info(file)) refuse(path);
  check(file, owner);
  return file;
}

function replace(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, data, { flag: 'wx', mode });
  try { renameSync(tmp, path); }
  catch (error) { unlinkSync(tmp); throw error; }
}
function record(path, owner) {
  installed[path] = { owner, hash: fingerprint(path) };
  replace(receipt, JSON.stringify(previous), 0o600);
}
function install(path, from, owner) {
  replace(path, readFileSync(from), owner === 'cli' ? 0o755 : 0o644);
  record(path, owner);
}

check(cli, 'cli');
const version = execFileSync(process.execPath, [bundle, '--version'], { encoding: 'utf8' }).trim();
if (mode === '--apm') {
  const manifest = join(import.meta.dirname, 'apm.yml');
  if (!readFileSync(manifest, 'utf8').split('\n').includes('version: ' + version.replace(/^cocell /, '')))
    fail('APM and CLI versions must match.');
  const targets = [checkSkill(claude, 'apm'), checkSkill(agents, 'apm')];
  const spec = join(pkg, 'apm.yml');
  if (info(pkg) && !installed[spec] && !installed[join(pkg, 'skills/co-cell/SKILL.md')]) refuse(pkg);
  directory(join(state, 'apm'), ['co-cell']);
  directory(pkg, ['apm.yml', 'skills']);
  directory(join(pkg, 'skills'), ['co-cell']);
  check(spec, 'source');
  const skill = checkSkill(join(pkg, 'skills/co-cell'), 'source');
  // Keep the previous CLI until APM has successfully deployed both Skills.
  install(skill, source, 'source');
  install(spec, manifest, 'source');
  try {
    execFileSync('apm', ['install', '-g', '--target', 'claude,codex', pkg], { stdio: 'inherit', timeout: 120000 });
  } catch (error) {
    console.error('APM install failed. Check APM or use --cli-only.');
    process.exit(error.status || 1);
  }
  for (const target of targets) {
    if (!readFileSync(target).equals(readFileSync(source))) refuse(target);
    record(target, 'apm');
  }
} else if (!mode) {
  install(checkSkill(claude, 'claude'), source, 'claude');
}
install(cli, bundle, 'cli');
console.log('Installed ' + version + ' at ' + cli);
if (!process.env.PATH?.split(':').includes(dirname(cli))) console.log('Add the CLI to your shell with: export PATH="$HOME/.local/bin:$PATH"');

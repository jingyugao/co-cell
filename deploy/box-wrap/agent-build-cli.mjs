#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const output = '/out';
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const maxDownload = 32 * 1024 ** 2;

async function download(source) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(120_000);
  for (let redirects = 0; redirects < 6; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Expected an HTTPS source');
    const response = await fetch(url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      url = new URL(response.headers.get('location'), url);
      continue;
    }
    if (!response.ok || !response.body) throw new Error('Download failed with HTTP ' + response.status);
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks, size);
        size += value.byteLength;
        if (size > maxDownload) throw new Error('Download exceeds 32 MiB');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
  }
  throw new Error('Too many HTTPS redirects');
}

async function installSkill(source, name) {
  if (source.startsWith('https://')) {
    const url = new URL(source);
    name ??= basename(dirname(url.pathname));
    if (!slug.test(name)) throw new Error('Invalid Skill name');
    const target = join(output, 'skills', name);
    const bytes = await download(source);
    await mkdir(dirname(target), { recursive: true });
    await mkdir(target);
    await writeFile(join(target, 'SKILL.md'), bytes);
    console.log('Installed Skill', name);
    return;
  }
  if (source.startsWith('github:')) {
    const spec = /^github:([\w.-]+\/[\w.-]+)#([\w./-]+):([\w./-]*)$/.exec(source);
    if (!spec || spec.slice(1).some(part => part.split('/').some(segment => segment === '..' || segment === '.')))
      throw new Error('Expected github:owner/repo#ref:path');
    const [, repo, ref, path] = spec;
    const temp = await mkdtemp(join(tmpdir(), 'co-cell-skill-'));
    try {
      const archive = join(temp, 'source.tar.gz');
      await writeFile(archive, await download('https://codeload.github.com/' + repo + '/tar.gz/' + encodeURIComponent(ref)));
      execFileSync('tar', ['-xzf', archive, '-C', temp], { stdio: 'ignore', timeout: 30_000 });
      const [folder, ...others] = (await readdir(temp)).filter(entry => entry !== 'source.tar.gz');
      if (!folder || others.length) throw new Error('Invalid GitHub archive');
      const directory = resolve(temp, folder, path);
      if (!(await realpath(directory)).startsWith(temp + sep)) throw new Error('Invalid Skill path');
      await installSkill(directory, name ?? basename(path || repo));
    } finally { await rm(temp, { recursive: true, force: true }); }
    return;
  }
  name ??= basename(resolve(source));
  if (!slug.test(name) || !(await lstat(join(source, 'SKILL.md'))).isFile()) throw new Error('Invalid Skill directory or name');
  await copyTree(source, join(output, 'skills', name));
  console.log('Installed Skill', name);
}

async function copyTree(source, target) {
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, errorOnExist: true, force: false });
}

async function exportPlugin(id) {
  const [name, market, extra] = id.split('@');
  if (!slug.test(name) || !market || !slug.test(market) || extra !== undefined) throw new Error('Expected plugin@marketplace');
  const plugins = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'plugins');
  const installed = JSON.parse(await readFile(join(plugins, 'installed_plugins.json'), 'utf8')).plugins?.[id];
  const version = installed?.[0]?.version;
  if (installed?.length !== 1 || typeof version !== 'string' || !versionPattern.test(version))
    throw new Error('Expected one installed plugin version');
  await copyTree(join(plugins, 'cache', market, name, version), join(output, 'plugins', market, name, version));
  console.log('Exported Claude plugin', id, version);
}

const [group, action, source, name, ...rest] = process.argv.slice(2);
try {
  if (group === 'skill' && ['install', 'fetch'].includes(action) && source && !rest.length) {
    await installSkill(source, name);
  } else if (group === 'plugin' && action === 'export' && source && !name) {
    await exportPlugin(source);
  } else if (group === 'fetch' && action && source && rest.length <= 1) {
    const fromSecret = action === '--url-file';
    const url = fromSecret ? (await readFile(source, 'utf8')).trim() : action;
    const dest = fromSecret ? name : source;
    const expected = fromSecret ? rest[0] : name;
    if (!dest || (!fromSecret && rest.length)) throw new Error('Expected co-cell fetch URL destination [sha256]');
    const bytes = await download(url);
    if (expected && createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Download digest mismatch');
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { flag: 'wx' });
    console.log('Fetched', dest);
  } else {
    throw new Error('Expected co-cell skill install/fetch, plugin export, or fetch');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

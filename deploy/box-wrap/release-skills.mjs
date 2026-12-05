// Install only release-owned links. Personal skills in the same directories survive upgrades.
import { lstat, mkdir, readdir, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

async function entries(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

export async function attachReleaseSkills({ release, assets, home, workspace }) {
  const disabled = await lstat(join(assets, 'cocell-skill-disabled')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const sources = [join(assets, 'skills')];
  // Project skills override same-name release skills.
  if (!disabled) sources.unshift(join(release, 'product/cocell/skills'));
  const desired = new Map();
  for (const source of sources) {
    for (const entry of await entries(source)) {
      if (entry.isDirectory()) desired.set(entry.name, join(source, entry.name));
    }
  }
  const harnessVersions = dirname(release);
  const managed = [
    [harnessVersions, 'product/cocell/skills'],
    [harnessVersions, 'assets/skills'],
    [join(dirname(harnessVersions), '../agents/versions'), 'assets/skills'],
    [join(workspace, '.cocell/agent-versions'), 'assets/skills'],
  ];
  for (const dest of [join(home, '.agents/skills'), join(workspace, '.cocell/codex/skills'), join(workspace, '.cocell/claude/skills')]) {
    if (desired.size) await mkdir(dest, { recursive: true, mode: 0o700 });
    const existing = new Map();
    for (const entry of await entries(dest)) {
      existing.set(entry.name, null);
      if (!entry.isSymbolicLink()) continue;
      const file = join(dest, entry.name);
      const target = await readlink(file);
      if (!managed.some(([root, directory]) => {
        const [revision, ...parts] = relative(root, target).split('/');
        return /^[a-f0-9]{64}$/.test(revision) && parts.join('/') === directory + '/' + entry.name;
      })) continue;
      existing.set(entry.name, target);
      if (!desired.has(entry.name)) await rm(file);
    }
    for (const [name, target] of desired) {
      const current = existing.get(name);
      if (current === null || current === target) continue;
      const file = join(dest, name);
      if (current === undefined) { await symlink(target, file); continue; }
      const temporary = join(dest, '.release-' + randomUUID());
      try { await symlink(target, temporary); await rename(temporary, file); }
      finally { await rm(temporary, { force: true }); }
    }
  }
}

import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillSummary } from '../../protocol/skill-types.js';
import { HttpError } from '../../util/errors.js';
import { maxBytes, maxFiles, skillName, type AssetFile } from '../shared-files/github-skill.js';
import { requireHarnessRelease } from '../shared-files/harness.js';
import { skillDescription, skillRevision, validateSkillPath, type BuiltinSkillProvider } from './catalog.js';

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class HarnessBuiltinSkills implements BuiltinSkillProvider {
  constructor(private readonly shared: string) {}

  private async release(requested?: string) {
    if (requested !== undefined && !skillRevision.test(requested)) throw new HttpError(404, 'Harness 版本不存在');
    const revision = await requireHarnessRelease(this.shared, requested).catch(error => {
      if (requested && missing(error)) throw new HttpError(404, 'Harness 版本不存在');
      throw error;
    });
    return { revision, skills: join(this.shared, 'harness', 'versions', revision, 'product/cocell/skills') };
  }

  private async summary(skills: string, revision: string, name: string): Promise<SkillSummary | undefined> {
    const directory = join(skills, name);
    const info = await lstat(directory).catch(error => { if (!missing(error)) throw error; });
    if (!info?.isDirectory()) return;
    const readme = join(directory, 'SKILL.md');
    const stat = await lstat(readme).catch(error => { if (!missing(error)) throw error; });
    if (!stat?.isFile()) return;
    if (stat.size > maxBytes) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
    const description = skillDescription(await readFile(readme));
    const timestamp = stat.mtime.toISOString();
    return { id: `builtin:${name}`, name, description, revision, source: { kind: 'builtin' }, createdAt: timestamp, updatedAt: timestamp };
  }

  async list(): Promise<SkillSummary[]> {
    const { skills, revision } = await this.release();
    const entries = await readdir(skills, { withFileTypes: true }).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    const summaries: SkillSummary[] = [];
    for (const name of entries.filter(entry => entry.isDirectory() && skillName.test(entry.name)).map(entry => entry.name).sort()) {
      const summary = await this.summary(skills, revision, name);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  async load(id: string, requested?: string): Promise<{ summary: SkillSummary; files: AssetFile[] }> {
    const name = id.slice('builtin:'.length);
    if (!id.startsWith('builtin:') || !skillName.test(name)) throw new HttpError(404, 'Skill 不存在');
    const { skills, revision } = await this.release(requested);
    const summary = await this.summary(skills, revision, name);
    if (!summary) throw new HttpError(404, 'Skill 不存在');
    const root = join(skills, name);
    const files: AssetFile[] = [];
    let bytes = 0;
    async function visit(parent: string) {
      for (const entry of await readdir(join(root, parent), { withFileTypes: true })) {
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        validateSkillPath(path, 422);
        if (entry.isDirectory()) {
          await visit(path);
          continue;
        }
        const file = join(root, path);
        const stat = await lstat(file);
        if (!stat.isFile()) throw new HttpError(422, 'Skill 只支持普通文件');
        bytes += stat.size;
        if (bytes > maxBytes || files.length >= maxFiles) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
        files.push({ path, bytes: await readFile(file), executable: Boolean(stat.mode & 0o111) });
      }
    }
    await visit('');
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { summary, files };
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { SkillDetail, SkillSource, SkillSummary } from '../../protocol/skill-types.js';
import { HttpError } from '../../util/errors.js';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import { fetchGithubSkill, maxBytes, maxFiles, skillName, type AssetFile } from '../shared-files/github-skill.js';

const customId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const skillRevision = /^[a-f0-9]{64}$/;
export const skillPathLimit = 2048;
export const skillTextEditLimit = 1024 * 1024;
const errCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const builtinId = (id: string) => id.startsWith('builtin:');

type CustomSource = Exclude<SkillSource, { kind: 'builtin' }>;
type PackageFile = { path: string; size: number; executable: boolean; text: boolean; sha256: string };
type PackageMetadata = { name: string; description: string; source: CustomSource };
type SkillPackage = PackageMetadata & { files: PackageFile[] };
type SkillRecord = { id: string; revision: string; createdAt: string; revisions: Record<string, string> };
type LocalInput = { name: string; description: string; content: string };
type GithubInput = Parameters<typeof fetchGithubSkill>[0];
type TextFile = { path: string; content: string };

export interface BuiltinSkillProvider {
  list(): Promise<SkillSummary[]>;
  load(id: string, revision?: string): Promise<{ summary: SkillSummary; files: AssetFile[] }>;
}

export function validateSkillPath(path: string, status = 400) {
  const bytes = Buffer.from(path, 'utf8');
  if (bytes.length > skillPathLimit || /^[a-z]:/i.test(path) || /[\\\x00-\x1f\x7f]/.test(path) || bytes.toString('utf8') !== path ||
      path.split('/').some(part => !part || Buffer.byteLength(part) > 255 ||
        ['.', '..', '.git'].includes(part.toLowerCase()) || part.startsWith('.shared-write-'))) {
    throw new HttpError(status, 'Skill 文件路径无效');
  }
}

function decodeText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return; }
}

function encodeText(content: string) {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > skillTextEditLimit) throw new HttpError(413, 'Skill 文本文件最大 1 MiB');
  if (decodeText(bytes) !== content) throw new HttpError(400, 'Skill 文件须为不含空字符的 UTF-8 文本');
  return bytes;
}

export function skillDescription(bytes: Buffer) {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(decodeText(bytes) ?? '');
  if (!header) return '';
  try {
    const description = parseYaml(header[1], { maxAliasCount: 0, logLevel: 'silent' })?.description;
    return typeof description === 'string' ? description.trim() : '';
  } catch { return ''; }
}

export function validateSkillPackagePaths(filePaths: string[]) {
  const paths = new Set<string>();
  for (const path of filePaths) {
    validateSkillPath(path, 422);
    if (paths.has(path)) throw new HttpError(422, 'Skill 包含重复文件路径');
    paths.add(path);
  }
  if (!paths.has('SKILL.md')) throw new HttpError(422, 'Skill 需要包含 SKILL.md');
  for (const path of paths) {
    for (let parent = path.lastIndexOf('/'); parent !== -1; parent = path.lastIndexOf('/', parent - 1)) {
      if (paths.has(path.slice(0, parent))) throw new HttpError(422, 'Skill 的文件和目录路径冲突');
    }
  }
}

function manifestFor(files: AssetFile[]): PackageFile[] {
  if (files.length > maxFiles) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
  validateSkillPackagePaths(files.map(file => file.path));
  let size = 0;
  return files.map(file => {
    if (!Buffer.isBuffer(file.bytes) || typeof file.executable !== 'boolean') throw new HttpError(422, 'Skill 文件数据无效');
    size += file.bytes.length;
    if (size > maxBytes) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
    return { path: file.path, size: file.bytes.length, executable: file.executable,
      text: decodeText(file.bytes) !== undefined, sha256: digest(file.bytes) };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function preparePackage(metadata: PackageMetadata, files: AssetFile[]) {
  const manifest: SkillPackage = { name: metadata.name, description: metadata.description, source: metadata.source, files: manifestFor(files) };
  const encoded = JSON.stringify(manifest);
  return { manifest, encoded, files, revision: digest(encoded) };
}

function normalizeGithubSource(input: Pick<GithubInput, 'repository' | 'directory' | 'ref'>) {
  const repository = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(input.repository);
  const directory = input.directory.replace(/^\/+|\/+$/g, '');
  const ref = input.ref || 'HEAD';
  if (!repository || repository.slice(1).some(part => part.startsWith('.'))) throw new HttpError(400, '请输入公开 GitHub 仓库地址');
  if (Buffer.from(directory).toString('utf8') !== directory ||
      (directory && directory.split('/').some(part => !part || part.startsWith('.') || /[\\\x00-\x1f\x7f]/.test(part)))) {
    throw new HttpError(400, 'Skill 子目录无效');
  }
  if (ref.length > 255 || ref === '.' || ref === '..' || /[\x00-\x1f\x7f]/.test(ref) || Buffer.from(ref).toString('utf8') !== ref) {
    throw new HttpError(400, 'GitHub 版本无效');
  }
  return { repository: `https://github.com/${repository[1]}/${repository[2].replace(/\.git$/, '')}`, ref, directory };
}

function summary(record: SkillRecord, revision: string, metadata: SkillPackage): SkillSummary {
  return { id: record.id, revision, name: metadata.name, description: metadata.description, source: metadata.source,
    createdAt: record.createdAt, updatedAt: record.revisions[revision] };
}

async function readJson<T>(path: string): Promise<T> {
  const text = await readFile(path, 'utf8');
  try { return JSON.parse(text); }
  catch (error) { throw new Error('Skill 存储元数据无效', { cause: error }); }
}

function validateName(name: string) {
  if (!skillName.test(name)) throw new HttpError(400, 'Skill 名称无效');
}

export class SkillCatalog {
  private readonly profiles: string;
  private readonly versions: string;
  private readonly coordinator: SharedCoordinator;
  private readonly importer: typeof fetchGithubSkill;
  private readonly builtin?: BuiltinSkillProvider;

  constructor(shared: string, options: { coordinator?: SharedCoordinator; importer?: typeof fetchGithubSkill; builtin?: BuiltinSkillProvider } = {}) {
    this.profiles = join(shared, 'skills/profiles');
    this.versions = join(shared, 'skills/versions');
    this.coordinator = options.coordinator ?? new MemoryCoordinator();
    this.importer = options.importer ?? fetchGithubSkill;
    this.builtin = options.builtin;
  }

  private recordPath(id: string) {
    if (builtinId(id)) throw new HttpError(403, '内置 Skill 由 Harness 管理');
    if (!customId.test(id)) throw new HttpError(404, 'Skill 不存在');
    return join(this.profiles, id + '.json');
  }

  /** Coordinate changes to a custom Skill and checks that must share its deletion lock. */
  async lock<T>(id: string, action: () => Promise<T>): Promise<T> {
    this.recordPath(id);
    return this.coordinator.run(`skills:${id}`, action);
  }

  private readRecord(id: string) {
    return readJson<SkillRecord>(this.recordPath(id)).catch(error => {
      if (errCode(error) === 'ENOENT') return undefined;
      throw error;
    });
  }

  private async requireRecord(id: string, expectedRevision?: string) {
    const record = await this.readRecord(id);
    if (!record) throw new HttpError(404, 'Skill 不存在');
    if (expectedRevision !== undefined && record.revision !== expectedRevision) throw new HttpError(409, 'Skill 已修改，请刷新后重试');
    return record;
  }

  private async loadCustom(record: SkillRecord, revision = record.revision) {
    if (!skillRevision.test(revision) || !Object.hasOwn(record.revisions, revision)) throw new HttpError(404, 'Skill 版本不存在');
    const version = join(this.versions, revision);
    const manifest = await readJson<SkillPackage>(join(version, 'manifest.json'));
    if (digest(JSON.stringify(manifest)) !== revision) throw new Error('Skill 存储清单与版本摘要不一致');
    return { summary: summary(record, revision, manifest), manifest, version };
  }

  private loadBuiltin(id: string, revision?: string) {
    if (!this.builtin) throw new HttpError(404, 'Skill 不存在');
    return this.builtin.load(id, revision);
  }

  private async profileIds() {
    const entries = await readdir(this.profiles).catch(error => { if (errCode(error) === 'ENOENT') return []; throw error; });
    return entries.sort().filter(entry => entry.endsWith('.json') && customId.test(entry.slice(0, -5)))
      .map(entry => entry.slice(0, -5));
  }

  async list(): Promise<SkillSummary[]> {
    const [ids, builtin] = await Promise.all([this.profileIds(), this.builtin?.list() ?? []]);
    const custom = await Promise.all(ids.map(async id => {
      const record = await this.readRecord(id);
      return record && (await this.loadCustom(record)).summary;
    }));
    return [...builtin, ...custom.filter(record => record !== undefined)];
  }

  async get(id: string, revision?: string): Promise<SkillDetail> {
    if (builtinId(id)) {
      const loaded = await this.loadBuiltin(id, revision);
      return { ...loaded.summary, files: loaded.files.map(file => ({ path: file.path, size: file.bytes.length,
        editable: false, executable: file.executable })) };
    }
    const loaded = await this.loadCustom(await this.requireRecord(id), revision);
    const local = loaded.manifest.source.kind === 'local';
    return { ...loaded.summary, files: loaded.manifest.files.map(({ path, size, executable, text }) =>
      ({ path, size, executable, editable: local && text && size <= skillTextEditLimit })) };
  }

  private async readAsset(version: string, file: PackageFile): Promise<AssetFile> {
    const bytes = await readFile(join(version, 'files', file.path));
    if (bytes.length !== file.size || digest(bytes) !== file.sha256) throw new Error('Skill 文件与存储清单不一致');
    return { path: file.path, executable: file.executable, bytes };
  }

  async read(id: string, path: string, revision?: string): Promise<TextFile> {
    validateSkillPath(path);
    let asset: AssetFile | undefined;
    if (builtinId(id)) {
      asset = (await this.loadBuiltin(id, revision)).files.find(file => file.path === path);
    } else {
      const { manifest, version } = await this.loadCustom(await this.requireRecord(id), revision);
      const file = manifest.files.find(file => file.path === path);
      if (file && !file.text) throw new HttpError(415, '仅支持读取 UTF-8 文本文件');
      if (file) asset = await this.readAsset(version, file);
    }
    if (!asset) throw new HttpError(404, 'Skill 文件不存在');
    const content = decodeText(asset.bytes);
    if (content === undefined) throw new HttpError(415, '仅支持读取 UTF-8 文本文件');
    return { path, content };
  }

  private async readPackageFiles(version: string, manifest: SkillPackage) {
    const files: AssetFile[] = [];
    for (const file of manifest.files) files.push(await this.readAsset(version, file));
    return files;
  }

  async snapshot(id: string, revision: string): Promise<{ name: string; description: string; source: SkillSource; files: AssetFile[] }> {
    const { manifest, version } = await this.loadCustom(await this.requireRecord(id), revision);
    const { name, description, source } = manifest;
    const files = await this.readPackageFiles(version, manifest);
    return { name, description, source, files };
  }

  async snapshotForBuild(id: string, revision: string): Promise<{ name: string; description: string; source: SkillSource; files: AssetFile[] }> {
    if (!builtinId(id)) return this.snapshot(id, revision);
    const { summary, files } = await this.loadBuiltin(id, revision);
    return { name: summary.name, description: summary.description, source: summary.source, files };
  }

  private async publishVersion(revision: string, manifest: string, files: AssetFile[]) {
    const destination = join(this.versions, revision);
    const existing = () => readFile(join(destination, 'manifest.json'), 'utf8').catch(error => {
      if (errCode(error) !== 'ENOENT') throw error;
    });
    if (await existing() === manifest) return;
    await mkdir(this.versions, { recursive: true });
    const staged = await mkdtemp(join(this.versions, '.package-'));
    try {
      for (const file of files) {
        const path = join(staged, 'files', file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.bytes, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
        if (file.executable) await chmod(path, 0o755);
      }
      await writeFile(join(staged, 'manifest.json'), manifest, { flag: 'wx' });
      await chmod(staged, 0o755);
      try { await rename(staged, destination); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(errCode(error) ?? '') || await existing() !== manifest) throw error;
      }
    } finally { await rm(staged, { recursive: true, force: true }); }
  }

  private save(id: string, metadata: PackageMetadata, files: AssetFile[], previous?: SkillRecord) {
    return this.savePackage(id, preparePackage(metadata, files), previous);
  }

  private async savePackage(id: string, { manifest, encoded, files, revision }: ReturnType<typeof preparePackage>, previous?: SkillRecord) {
    await this.publishVersion(revision, encoded, files);
    if (previous?.revision === revision) return summary(previous, revision, manifest);

    const now = new Date().toISOString();
    const record: SkillRecord = { id, revision, createdAt: previous?.createdAt ?? now, revisions: { ...previous?.revisions, [revision]: now } };
    await mkdir(this.profiles, { recursive: true });
    const location = this.recordPath(id);
    const staged = location + '.' + randomUUID();
    try {
      await writeFile(staged, JSON.stringify(record), { flag: 'wx' });
      // Recheck the per-ID lease immediately before publishing the pointer.
      await this.lock(id, () => rename(staged, location));
    } finally { await rm(staged, { force: true }); }
    return summary(record, revision, manifest);
  }

  async registerPackage(input: PackageMetadata & { id?: string; files: AssetFile[] },
    { deduplicate = true }: { deduplicate?: boolean } = {}): Promise<SkillSummary> {
    const id = input.id ?? randomUUID();
    if (!customId.test(id)) throw new HttpError(400, 'Skill ID 无效');
    validateName(input.name);
    let source: CustomSource;
    if (input.source.kind === 'local') source = { kind: 'local' };
    else if (input.source.kind === 'github' && /^[a-f0-9]{40}$/.test(input.source.commit)) {
      source = { kind: 'github', ...normalizeGithubSource(input.source), commit: input.source.commit };
    } else throw new HttpError(422, 'Skill 来源无效');
    const prepared = preparePackage({ name: input.name, description: input.description, source }, input.files);
    // Keep the bytes validated above stable while waiting for the registry lock.
    prepared.files = prepared.files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) }));
    const { revision } = prepared;
    const registerAtId = () => this.lock(id, async () => {
      const record = await this.readRecord(id);
      if (record) {
        if (!deduplicate && Object.hasOwn(record.revisions, revision)) return (await this.loadCustom(record, revision)).summary;
        throw new HttpError(409, 'Skill ID 已存在');
      }
      return this.savePackage(id, prepared);
    });
    // Import receipts use the upload ID, including when another Skill has identical content.
    if (!deduplicate) return registerAtId();
    return this.coordinator.run('skills:registry', async () => {
      for (const candidate of await this.profileIds()) {
        const record = await this.readRecord(candidate);
        if (!record || !Object.hasOwn(record.revisions, revision)) continue;
        const existing = await this.lock(candidate, async () => {
          const current = await this.readRecord(candidate);
          if (current && Object.hasOwn(current.revisions, revision)) return (await this.loadCustom(current, revision)).summary;
        });
        if (existing) return existing;
      }
      return registerAtId();
    });
  }

  async create(input: LocalInput & { id?: string }): Promise<SkillSummary> {
    const id = input.id ?? randomUUID();
    if (!customId.test(id)) throw new HttpError(400, 'Skill ID 无效');
    validateName(input.name);
    const files = [{ path: 'SKILL.md', bytes: encodeText(input.content), executable: false }];
    return this.lock(id, async () => {
      if (await this.readRecord(id)) throw new HttpError(409, 'Skill ID 已存在');
      return this.save(id, { name: input.name, description: input.description, source: { kind: 'local' } }, files);
    });
  }

  private editLocal(id: string, expectedRevision: string, edit: (snapshot: PackageMetadata & { files: AssetFile[] }) => void) {
    return this.lock(id, async () => {
      const previous = await this.requireRecord(id, expectedRevision);
      const { manifest, version } = await this.loadCustom(previous);
      if (manifest.source.kind !== 'local') throw new HttpError(403, '仅支持编辑本地 Skill');
      const snapshot = { ...manifest, files: await this.readPackageFiles(version, manifest) };
      edit(snapshot);
      return this.save(id, snapshot, snapshot.files, previous);
    });
  }

  async update(id: string, input: LocalInput & { expectedRevision: string }): Promise<SkillSummary> {
    return this.editLocal(id, input.expectedRevision, snapshot => {
      validateName(input.name);
      const readme = snapshot.files.find(file => file.path === 'SKILL.md')!;
      this.requireEditable(readme);
      readme.bytes = encodeText(input.content);
      snapshot.name = input.name;
      snapshot.description = input.description;
    });
  }

  async replaceLocalPackage(id: string, { name, description, files, expectedRevision }:
    { name: string; description: string; files: AssetFile[]; expectedRevision: string }): Promise<SkillSummary> {
    validateName(name);
    const prepared = preparePackage({ name, description, source: { kind: 'local' } }, files);
    prepared.files = prepared.files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) }));
    return this.lock(id, async () => {
      const previous = await this.requireRecord(id);
      const { summary: current } = await this.loadCustom(previous);
      if (current.source.kind !== 'local') throw new HttpError(403, '仅支持编辑本地 Skill');
      if (current.revision === prepared.revision) return current;
      if (current.revision !== expectedRevision) throw new HttpError(409, 'Skill 已修改，请刷新后重试');
      return this.savePackage(id, prepared, previous);
    });
  }

  private requireEditable(file: AssetFile) {
    if (file.bytes.length > skillTextEditLimit || decodeText(file.bytes) === undefined) {
      throw new HttpError(415, '仅支持编辑 1 MiB 以内的 UTF-8 文本文件');
    }
  }

  async writeFile(id: string, input: TextFile & { expectedRevision: string }): Promise<SkillSummary> {
    return this.editLocal(id, input.expectedRevision, ({ files }) => {
      validateSkillPath(input.path);
      const previous = files.find(file => file.path === input.path);
      if (previous) this.requireEditable(previous);
      const bytes = encodeText(input.content);
      if (previous) previous.bytes = bytes;
      else files.push({ path: input.path, bytes, executable: false });
    });
  }

  async deleteFile(id: string, input: { path: string; expectedRevision: string }): Promise<SkillSummary> {
    return this.editLocal(id, input.expectedRevision, snapshot => {
      validateSkillPath(input.path);
      const index = snapshot.files.findIndex(file => file.path === input.path);
      if (index === -1) throw new HttpError(404, 'Skill 文件不存在');
      if (input.path === 'SKILL.md') throw new HttpError(422, 'Skill 需要包含 SKILL.md');
      this.requireEditable(snapshot.files[index]);
      snapshot.files.splice(index, 1);
    });
  }

  private async fetchPackage(input: GithubInput): Promise<{ metadata: PackageMetadata; files: AssetFile[] }> {
    validateName(input.name);
    const { repository, directory, ref } = normalizeGithubSource(input);
    const imported = await this.importer({ ...input, directory, ref });
    if (imported.source.repository !== repository || imported.source.directory !== directory ||
        imported.source.ref !== ref || imported.source.name !== input.name || !/^[a-f0-9]{40}$/.test(imported.source.commit)) {
      throw new HttpError(422, 'GitHub Skill 来源无效');
    }
    const readme = imported.files.find(file => file.path === 'SKILL.md');
    if (!readme) throw new HttpError(422, 'Skill 需要包含 SKILL.md');
    if (readme.bytes.length > maxBytes) throw new HttpError(413, 'Skill 最多 512 个文件、16 MiB');
    const source: CustomSource = { kind: 'github', repository, ref, directory, commit: imported.source.commit };
    return { metadata: { name: input.name, description: skillDescription(readme.bytes), source }, files: imported.files };
  }

  async importGithub(input: GithubInput): Promise<SkillSummary> {
    const { metadata, files } = await this.fetchPackage(input);
    const id = randomUUID();
    return this.lock(id, () => this.save(id, metadata, files));
  }

  async updateGithub(id: string, input: { ref: string; expectedRevision: string }): Promise<SkillSummary> {
    const { manifest } = await this.loadCustom(await this.requireRecord(id, input.expectedRevision));
    if (manifest.source.kind !== 'github') throw new HttpError(409, 'Skill 来源不是 GitHub');
    const { repository, directory } = manifest.source;
    const { metadata, files } = await this.fetchPackage({ name: manifest.name, repository, directory, ref: input.ref });
    return this.lock(id, async () => {
      const previous = await this.requireRecord(id, input.expectedRevision);
      return this.save(id, metadata, files, previous);
    });
  }

  async delete(id: string, expectedRevision: string): Promise<void> {
    await this.lock(id, async () => {
      await this.requireRecord(id, expectedRevision);
      await this.lock(id, () => unlink(this.recordPath(id)));
    });
  }
}

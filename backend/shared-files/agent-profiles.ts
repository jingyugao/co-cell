import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import type { AgentHarnesses, AgentHarnessInput, AgentModelCatalogInput, AgentModelDefaultsInput, AgentProfile, AgentSkill } from '../../protocol/agent-profile-types.js';
import type { AgentKind } from '../../protocol/types.js';
import { AgentHarnessCredentials, agentModelAsset, harnessKinds, harnessModels, publicHarnesses, sameClaudeConnection, type AgentModelDiscoveryInput, type StoredAgentHarnesses } from './agent-harnesses.js';
import type { AgentModels } from '../models/agent-models.js';
import type { ModelService } from '../models/service.js';
import { SharedFiles } from './service.js';
import { maxBytes, maxFiles, skillName, type AssetFile } from './github-skill.js';
import { skillDescription, type SkillCatalog } from '../skills/catalog.js';
import { HttpError } from '../../util/errors.js';
import { anthropicBaseUrl } from '../models/service.js';
import { requireHarnessRelease } from './harness.js';
import { verifyAgentImage } from './agent-image.js';
import type { AgentImageRef, AgentReleaseManifest } from '../../protocol/agent-builder.js';
import type { AgentReleasePublisher } from './agent-oss.js';

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const exists = async (path: string) =>
  lstat(path).then(
    () => true,
    (e) => {
      if (missing(e)) return false;
      throw e;
    },
  );
const digest = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
function releaseId(revision: string) {
  const variant = (8 | (parseInt(revision[16], 16) & 3)).toString(16);
  return [revision.slice(0, 8), revision.slice(8, 12), '8' + revision.slice(13, 16),
    variant + revision.slice(17, 20), revision.slice(20, 32)].join('-');
}
const validId = /^(?:default|[a-f0-9-]{36})$/;
const disabledSkillMarker = 'cocell-skill-disabled';
const deploymentManifest = new URL('../../deploy/box-wrap/agent.yaml', import.meta.url);
type SkillBinding = { skillId: string; revision: string };
type AgentRecord = Omit<AgentProfile, 'coCellSkillEnabled' | 'harnesses' | 'skills' | 'centralDefaultsEnabled'> & { skillBindings: SkillBinding[] };
type AgentDraft = AgentRecord & Pick<AgentProfile, 'coCellSkillEnabled'>;
type BoundSkillMetadata = Pick<AgentSkill, 'name' | 'description' | 'source'>;
const compareBindings = (a: SkillBinding, b: SkillBinding) => a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0;
const defaultsRevision = (profile: AgentRecord) => digest(JSON.stringify([profile.revision, profile.centralModelDefaults]));
const checkRevision = (profile: AgentRecord, expectedRevision: string) => {
  if (profile.revision !== expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
};
const readRuntime = async (path: string): Promise<StoredAgentHarnesses | undefined> =>
  readFile(path, 'utf8').then(JSON.parse, error => {
    if (!missing(error)) throw error;
  });
export async function assetFiles(directory: string, normalizeModes = false) {
  const files: AssetFile[] = [];
  let bytes = 0;
  async function visit(relative: string) {
    if (normalizeModes) await chmod(join(directory, relative), 0o755);
    for (const e of (await readdir(join(directory, relative), { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const path = join(relative, e.name),
        file = join(directory, path);
      if (e.isDirectory()) await visit(path);
      else {
        if (!e.isFile()) throw new HttpError(422, 'Agent 配置只支持普通文件');
        const stat = await lstat(file);
        bytes += stat.size;
        if (bytes > maxBytes || files.length >= maxFiles) throw new HttpError(413, 'Agent 配置最多 512 个文件、16 MiB');
        if (normalizeModes) await chmod(file, stat.mode & 0o111 ? 0o755 : 0o644);
        files.push({ path, bytes: await readFile(file), executable: Boolean(stat.mode & 0o111) });
      }
    }
  }
  await visit('');
  return files;
}
type Mutation = (assets: string) => Promise<void>;
export class AgentProfiles {
  readonly root: string;
  constructor(
    private shared: string,
    private coordinator: SharedCoordinator = new MemoryCoordinator(),
    private publish?: (revision: string, files: AssetFile[]) => Promise<void>,
    private credentials?: AgentHarnessCredentials,
    private skills?: Pick<SkillCatalog, 'get' | 'snapshot' | 'registerPackage'>,
    private records?: string,
    private publishReleaseObjects?: AgentReleasePublisher,
  ) {
    this.root = join(shared, 'agents');
  }
  verifyImage(harnessRevision: string, releaseRevision?: string, pinned?: AgentImageRef) {
    const registry = releaseRevision && this.records ? this.records : join(this.shared, 'harness');
    return verifyAgentImage(join(registry, 'layers'), join(this.shared, 'harness/versions', harnessRevision), releaseRevision, pinned);
  }
  get releaseOssConfigured() { return Boolean(this.records && this.publishReleaseObjects); }
  lock<T>(key: string, action: () => Promise<T>): Promise<T> {
    return this.coordinator.run('agents:' + key, action);
  }
  assets(revision: string) {
    if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error('Invalid Agent revision');
    return join(this.root, 'versions', revision, 'assets');
  }
  private record(id: string) {
    if (!validId.test(id)) throw new HttpError(404, 'Agent 不存在');
    return join(this.root, 'profiles', id + '.json');
  }
  private async readRecord(id: string): Promise<AgentRecord> {
    const sealed = await this.availableRelease(id);
    if (sealed) {
      const { name, description, harnessRevision } = sealed.manifest;
      return { id, name, description, revision: sealed.revision, release: { digest: 'sha256:' + sealed.revision, harnessRevision },
        remoteSkills: [], skillBindings: [] };
    }
    let profile: AgentRecord;
    try {
      profile = JSON.parse(await readFile(this.record(id), 'utf8'));
    } catch (e) {
      if (missing(e)) throw new HttpError(404, 'Agent 不存在');
      throw e;
    }
    return { ...profile, remoteSkills: profile.remoteSkills ?? [], skillBindings: profile.skillBindings ?? [] };
  }
  private async draft(id: string): Promise<AgentDraft> {
    const profile = await this.readRecord(id);
    return { ...profile, coCellSkillEnabled: !(await exists(join(this.profileAssets(profile), disabledSkillMarker))) };
  }
  private profileAssets(profile: Pick<AgentProfile, 'revision' | 'release'>) {
    if (!profile.release) return this.assets(profile.revision);
    if (!/^[a-f0-9]{64}$/.test(profile.release.harnessRevision)) throw new Error('Invalid Harness revision');
    return join(this.shared, 'harness/versions', profile.release.harnessRevision, 'assets');
  }
  /** Build only a text index. Skill bodies and scripts remain on the read-only guest mount. */
  async centralInstructions(id: string, engineRevision: string) {
    const profile = await this.draft(id);
    const assets = this.profileAssets(profile);
    const revision = profile.release?.harnessRevision ?? engineRevision;
    if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid Harness revision');
    const guest = (path: string) => join('/var/lib/cellbox/shared', relative(this.shared, path));
    const instructions = await readFile(join(assets, 'AGENTS.md'), 'utf8');
    const skills = new Map<string, string>();
    const sources = [join(assets, 'skills')];
    if (profile.coCellSkillEnabled) sources.unshift(join(this.shared, 'harness/versions', revision, 'product/cocell/skills'));
    for (const source of sources) {
      const entries = await readdir(source, { withFileTypes: true }).catch(error => {
        if (missing(error)) return [];
        throw error;
      });
      for (const entry of entries) {
        if (!entry.isDirectory() || !skillName.test(entry.name)) continue;
        const path = join(source, entry.name, 'SKILL.md');
        const description = skillDescription(await readFile(path)).slice(0, 1024);
        skills.set(entry.name, JSON.stringify({ name: entry.name, description, path: guest(path) }));
      }
    }
    const index = [...skills.keys()].sort().map(name => skills.get(name)).join('\n');
    const docs = join(assets, 'docs');
    return [
      `Project instructions from ${guest(assets)}/AGENTS.md`,
      instructions,
      await exists(docs) && `Read-only project documentation is in ${guest(docs)}.`,
      index && 'When a skill applies, read its SKILL.md using the remote shell. Resolve relative paths from its directory. Run commands only in the bound remote workspace.',
      index,
    ].filter(Boolean).join('\n\n');
  }

  private async sealedRecord(id: string) {
    if (!this.records || id === 'default') return;
    if (!validId.test(id)) throw new HttpError(404, 'Agent 不存在');
    const bytes = await readFile(join(this.records, id, 'release.json'), 'utf8').catch(error => {
      if (!missing(error)) throw error;
    });
    if (bytes === undefined) return;
    const revision = digest(bytes);
    const manifest = JSON.parse(bytes) as AgentReleaseManifest;
    if (releaseId(revision) !== id || !/^[a-f0-9]{64}$/.test(manifest.harnessRevision))
      throw new Error('受保护的 Agent Release 与内容 ID 不符');
    return { bytes, revision, manifest };
  }
  private releaseReceipt(revision: string) { return join(this.root, 'published-releases', revision); }
  private async availableRelease(id: string) {
    const sealed = await this.sealedRecord(id);
    if (sealed?.manifest.builder === 'docker' && !await exists(this.releaseReceipt(sealed.revision))) return;
    return sealed;
  }
  async hasSealedRelease(revision?: string) {
    if (!this.records) return false;
    return Boolean(revision && (await this.sealedRecord(releaseId(revision)))?.revision === revision);
  }
  async releaseManifest(id: string) {
    const sealed = await this.availableRelease(id);
    if (sealed) return sealed.bytes;
    const { release, revision } = await this.readRecord(id);
    if (!release) throw new HttpError(404, '此 Agent 没有构建 Release');
    const manifest = await readFile(join(dirname(this.assets(revision)), 'release.json'), 'utf8');
    if ('sha256:' + digest(manifest) !== release.digest) throw new HttpError(409, 'Release 清单与已发布的摘要不符');
    return manifest;
  }
  async hasPublishedHarness(revision: string, inode: string, jobId: string, releaseDigest?: string) {
    if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error('Invalid Harness revision');
    try {
      if (this.records) {
        const receipt = JSON.parse(await readFile(join(this.records, '.receipts', jobId), 'utf8'));
        if (!releaseDigest || receipt.harnessRevision !== revision || receipt.publicationInode !== inode || receipt.releaseDigest !== releaseDigest)
          return false;
      }
      const entry = await lstat(join(this.shared, 'harness', 'versions', revision), { bigint: true });
      return entry.isDirectory() && String(entry.ino) === inode;
    }
    catch (error) { if (missing(error)) return false; throw error; }
  }
  /** Publish an independently selectable version, after the trusted worker has installed its Harness. */
  async publishRelease(name: string, description: string, runtime: StoredAgentHarnesses,
    contents: Omit<AgentReleaseManifest, 'format' | 'name' | 'description' | 'runtimeDigest'>): Promise<AgentProfile> {
    const harnessRevision = await requireHarnessRelease(this.shared, contents.harnessRevision, true);
    const releaseRoot = join(this.shared, 'harness', 'versions', harnessRevision);
    for (const path of ['agent.yaml', 'assets/AGENTS.md']) {
      if (!(await lstat(join(releaseRoot, path))).isFile()) throw new HttpError(409, 'Agent Release 缺少配置文件');
    }
    const manifest: AgentReleaseManifest = { format: 1, name, description, ...contents, runtimeDigest: digest(JSON.stringify(runtime)) };
    const revision = digest(JSON.stringify(manifest));
    // Keep project storage compatible with the existing CHAR(36) Agent identifier.
    const id = releaseId(revision);
    const sealed = await this.sealedRecord(id);
    if (sealed?.revision !== revision) throw new HttpError(409, '发布者未确认固定的 Agent Release');
    if (contents.builder === 'docker') {
      if (!this.releaseOssConfigured) throw new HttpError(503, 'Agent Release OSS 尚未配置');
      const receipt = this.releaseReceipt(revision);
      if (!await exists(receipt)) {
        await this.publishReleaseObjects!({ revision, manifest: sealed.bytes, harnessRevision,
          bundle: join(this.records!, '.bundles', harnessRevision + '.tar.gz') });
        await writeFile(receipt, '', { flag: 'wx', mode: 0o600 }).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
    }
    return this.get(id);
  }
  private skillCatalog() {
    if (!this.skills) throw new HttpError(503, 'Skill 库尚未初始化');
    return this.skills;
  }
  private async describeBinding(binding: SkillBinding, snapshot?: BoundSkillMetadata): Promise<AgentSkill> {
    const catalog = this.skillCatalog();
    const latest = await catalog.get(binding.skillId);
    const updateAvailable = latest.revision !== binding.revision;
    const { name, description, source } = snapshot ?? (updateAvailable ? await catalog.get(binding.skillId, binding.revision) : latest);
    return { ...binding, latestRevision: latest.revision, name, description, source, updateAvailable };
  }
  private publicProfile({ skillBindings: _, ...profile }: AgentDraft, skills: AgentSkill[], runtime?: StoredAgentHarnesses): AgentProfile {
    return { ...profile, skills, harnesses: publicHarnesses(runtime) };
  }
  private async describeProfile(profile: AgentDraft): Promise<AgentProfile> {
    const skills = await Promise.all(profile.skillBindings.map(binding => this.describeBinding(binding)));
    return this.publicProfile(profile, skills, await this.runtime(profile.revision));
  }
  async get(id: string): Promise<AgentProfile> {
    const profile = await this.draft(id);
    try { return await this.describeProfile(profile); }
    catch (error) {
      // The profile may have been unbound and the Skill deleted during this read.
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      const current = await this.draft(id);
      if (current.revision === profile.revision) throw error;
      return this.describeProfile(current);
    }
  }
  private ownRuntime(revision: string) {
    return readRuntime(join(dirname(this.assets(revision)), 'runtime.json'));
  }
  async runtime(revision: string): Promise<StoredAgentHarnesses | undefined> {
    if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error('Invalid Agent revision');
    const sealed = await this.availableRelease(releaseId(revision));
    if (sealed) {
      const bytes = await readFile(join(this.records!, releaseId(revision), 'runtime.json'));
      if (sealed.revision !== revision || digest(bytes) !== sealed.manifest.runtimeDigest) throw new Error('Agent Release 运行配置摘要不符');
      return JSON.parse(bytes.toString('utf8')) as StoredAgentHarnesses;
    }
    if (!await exists(this.assets(revision))) throw new HttpError(409, 'Agent revision 文件缺失');
    const runtime = await this.ownRuntime(revision);
    const claude = runtime?.harnesses['claude-code'];
    if (runtime && (!claude || claude.models)) return runtime;
    const legacy = await readRuntime(join(this.root, 'legacy-runtime.json'));
    if (!runtime) return legacy;
    const migrated = legacy?.harnesses['claude-code'];
    if (!claude || !migrated?.models || !sameClaudeConnection(claude, migrated)) return runtime;
    // Existing Boxes retain their revision and inherit the directory for their original channel.
    return { harnesses: { ...runtime.harnesses,
      'claude-code': { ...claude, models: [...new Set([claude.model, ...migrated.models])] } } };
  }
  async projectHarnesses(id: string) {
    const profile = await this.readRecord(id);
    return { runtime: await this.runtime(profile.revision), frozen: Boolean(profile.release),
      centralModelDefaults: profile.centralModelDefaults, revision: defaultsRevision(profile) };
  }
  async setModelCatalog(id: string, kind: AgentKind, input: AgentModelCatalogInput,
    models: Pick<AgentModels, 'modelCatalog' | 'centralDefaultsEnabled' | 'catalogSaved'>) {
    const source = await this.projectHarnesses(id);
    if (source.revision !== input.expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
    // Check live availability outside the Agent lock. Never trust client-side discovery results.
    const catalog = await models.modelCatalog(source, kind);
    const available = new Set(catalog.compatible ?? catalog.models);
    const selected = new Set(input.models);
    if (!selected.has(input.model)) throw new HttpError(400, '默认模型必须在已选择的模型中');
    if (input.models.some(name => !available.has(name))) throw new HttpError(409, '模型当前不可用，请刷新后重新选择');
    const runtime = source.runtime!;
    const entry = runtime.harnesses[kind]!;
    const preferenceOnly = models.centralDefaultsEnabled && catalog.explicit && selected.size === catalog.enabled.length &&
      catalog.enabled.every(name => selected.has(name));
    const updated = preferenceOnly
      ? await this.savePreference(id, kind, input.expectedRevision, input.model === entry.model ? null : input.model)
      : await this.lock(id, async () => {
        const profile = await this.draft(id);
        if (defaultsRevision(profile) !== input.expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
        const next = { ...entry, models: [...selected], model: input.model, explicitModels: true as const };
        this.applyPreference(profile, kind, null);
        return this.save(profile, async () => {}, { harnesses: { ...runtime.harnesses, [kind]: next } });
      });
    models.catalogSaved(source, kind);
    return updated;
  }
  // Preferences must not republish the assets. Their paths appear in pinned session instructions.
  async setCentralModelDefault(id: string, kind: AgentKind, { model, expectedRevision }: AgentModelDefaultsInput,
    models: Pick<AgentModels, 'centralDefaults'>) {
    // Discovery may contact the channel. Check the revision again under the lock before publishing.
    const source = await this.projectHarnesses(id);
    if (source.frozen) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
    if (source.revision !== expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
    const entry = source.runtime?.harnesses[kind];
    if (!entry) throw new HttpError(409, 'Agent 未启用该引擎');
    if (model !== null) {
      const { engines } = await models.centralDefaults(source, kind);
      if (!engines[kind]?.models.includes(model)) throw new HttpError(409, '模型当前不可用，请刷新后重新选择');
    }
    return this.savePreference(id, kind, expectedRevision, model === entry.model ? null : model);
  }
  private applyPreference(profile: AgentRecord, kind: AgentKind, model: string | null) {
    const defaults = { ...profile.centralModelDefaults };
    if (model === null) delete defaults[kind];
    else defaults[kind] = model;
    profile.centralModelDefaults = Object.keys(defaults).length ? defaults : undefined;
  }
  private savePreference(id: string, kind: AgentKind, expectedRevision: string, model: string | null) {
    return this.lock(id, async () => {
      const profile = await this.readRecord(id);
      if (profile.release) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
      if (defaultsRevision(profile) !== expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
      const result = await this.get(id);
      this.applyPreference(profile, kind, model);
      await this.writeRecord(this.record(id), profile, 0o644);
      return { ...result, centralModelDefaults: profile.centralModelDefaults };
    });
  }
  async profileRuntime(id: string) {
    return this.runtime((await this.readRecord(id)).revision);
  }
  async migrateModels(models: Pick<ModelService, 'agentMigrationDefaults'>) {
    await this.lock('default', async () => {
      const profile = await this.draft('default');
      const own = await this.ownRuntime(profile.revision);
      const path = join(this.root, 'legacy-runtime.json');
      let runtime = await readRuntime(path);
      if (!runtime) {
        if (own) return;
        runtime = this.credentials!.migrate(await models.agentMigrationDefaults());
        await this.writeRecord(path, runtime, 0o600);
      } else {
        const claude = runtime.harnesses['claude-code'];
        if (claude && !claude.models) {
          const legacy = (await models.agentMigrationDefaults())['claude-code'];
          const sameChannel = legacy && anthropicBaseUrl(legacy.endpoint) === claude.endpoint
            && (legacy.authMode ?? 'api-key') === (claude.authMode ?? 'api-key')
            && legacy.apiKey === this.credentials!.open('claude-code', claude);
          claude.models = [...new Set([claude.model, ...(sameChannel ? legacy.models ?? [] : [])])];
          await this.writeRecord(path, runtime, 0o600);
        }
      }
      if (!own) await this.save(profile, async () => {}, runtime);
    });
  }
  async discoverModels(kind: AgentKind, input: AgentModelDiscoveryInput, id?: string): Promise<string[]> {
    if (!this.credentials) throw new HttpError(503, 'Agent 凭据加密尚未初始化');
    const previous = id ? await this.profileRuntime(id) : undefined;
    return this.credentials.discoverModels(kind, input, previous);
  }
  async coCellSkillEnabled(revision: string): Promise<boolean> {
    return !(await exists(join(this.assets(revision), disabledSkillMarker)));
  }
  private async profileIds() {
    const names = await readdir(join(this.root, 'profiles'));
    const ids = names.filter(name => name.endsWith('.json') && validId.test(name.slice(0, -5))).map(name => name.slice(0, -5));
    if (this.records) {
      const releases = (await readdir(this.records)).filter(id => validId.test(id));
      for (const id of releases) if (await this.availableRelease(id)) ids.push(id);
    }
    return [...new Set(ids)].sort();
  }
  async list(): Promise<AgentProfile[]> {
    return Promise.all((await this.profileIds()).map(id => this.get(id)));
  }
  lockSkillBindings<T>(action: () => Promise<T>): Promise<T> {
    return this.lock('skill-bindings', action);
  }
  async usesSkill(skillId: string): Promise<boolean> {
    // The deletion route shares the binding publication lock. The scan only reads atomic Agent pointers.
    for (const id of await this.profileIds()) {
      if ((await this.readRecord(id)).skillBindings.some(binding => binding.skillId === skillId)) return true;
    }
    return false;
  }
  async init() {
    await mkdir(join(this.root, 'profiles'), { recursive: true });
    await mkdir(join(this.root, 'versions'), { recursive: true });
    await mkdir(join(this.root, 'published-releases'), { recursive: true, mode: 0o700 });
    await this.lock('default', async () => {
      if (await exists(this.record('default'))) return;
      const revision = (await readFile(join(this.shared, 'harness/current'), 'utf8').catch(error => {
        if (missing(error)) return '';
        throw error;
      })).trim();
      const bundled = /^[a-f0-9]{64}$/.test(revision)
        ? join(this.shared, 'harness/versions', revision, 'assets')
        : undefined;
      await this.save(
        { id: 'default', name: '默认 Agent', description: '', revision: '', remoteSkills: [], skillBindings: [], coCellSkillEnabled: true },
        async (assets) => {
          for (const name of ['AGENTS.md', 'docs', 'skills']) {
            const source =
              bundled && (await exists(join(bundled, name))) ? join(bundled, name) : join(this.shared, name);
            if (await exists(source)) {
              // Legacy skills share their root with the catalog's metadata directories.
              const catalogDirs = source === join(this.shared, 'skills')
                ? ['profiles', 'versions', 'imports'].map(dir => join(source, dir)) : [];
              await cp(source, join(assets, name), { recursive: true,
                filter: path => !catalogDirs.includes(path) || exists(join(path, 'SKILL.md')) });
            }
          }
        },
      );
    });
    if (this.skills) {
      for (const id of await this.profileIds()) await this.registerLegacySkills(id, this.skills);
    }
  }
  private registerLegacySkills(id: string, catalog: Pick<SkillCatalog, 'registerPackage'>) {
    return this.lock(id, async () => {
      const profile = await this.draft(id);
      if (profile.release) return;
      if (profile.skillBindings.length) return;
      const directory = join(this.assets(profile.revision), 'skills');
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (missing(error)) return [];
        throw error;
      });
      if (entries.length === 0) return;
      const bindings: SkillBinding[] = [];
      for (const entry of entries) {
        const name = entry.name;
        if (!entry.isDirectory() || !skillName.test(name)) throw new HttpError(422, '每个 skill 需要 skills/<名称>/SKILL.md');
        const files = await assetFiles(join(directory, name));
        const readme = files.find(file => file.path === 'SKILL.md');
        if (!readme) throw new HttpError(422, '每个 skill 需要 skills/<名称>/SKILL.md');
        const remote = profile.remoteSkills.find(skill => skill.name === name);
        const skill = await catalog.registerPackage({ name, description: skillDescription(readme.bytes), files,
          source: remote ? { kind: 'github', repository: remote.repository, ref: remote.ref, directory: remote.directory, commit: remote.commit }
            : { kind: 'local' } });
        bindings.push({ skillId: skill.id, revision: skill.revision });
      }
      const runtime = await this.ownRuntime(profile.revision);
      await this.save({ ...profile, skillBindings: bindings }, async () => {}, runtime, { addedBindings: bindings });
    });
  }
  create(name: string, description: string, source?: string, coCellSkillEnabled?: boolean, harnesses?: AgentHarnesses<AgentHarnessInput>) {
    return this.lock('create', async () => {
      const previous = source ? await this.draft(source) : undefined;
      if (previous?.release) throw new HttpError(409, '请在构建器中编辑草稿并生成新 Release');
      const runtime = harnesses && this.configureHarnesses(harnesses);
      const profile: AgentDraft = {
        id: randomUUID(), name, description,
        revision: previous?.revision ?? '',
        remoteSkills: previous?.remoteSkills ?? [],
        skillBindings: previous?.skillBindings ?? [],
        coCellSkillEnabled: coCellSkillEnabled ?? previous?.coCellSkillEnabled ?? true,
      };
      return this.save(profile, async () => {}, runtime, { addedBindings: profile.skillBindings });
    });
  }
  files(profile: Pick<AgentProfile, 'revision' | 'release'>) {
    return new SharedFiles(this.profileAssets(profile), true);
  }
  async draftSnapshot(profile: AgentProfile) {
    if (profile.release) throw new HttpError(409, 'Release 已固定，请打开对应的构建草稿');
    const files = await assetFiles(this.assets(profile.revision));
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return Object.fromEntries(files.filter(file => !['agent.yaml', disabledSkillMarker].includes(file.path)).map(file => {
      try { return [file.path, decoder.decode(file.bytes)]; }
      catch { throw new HttpError(422, '旧 Agent 包含非 UTF-8 文件，无法复制：' + file.path); }
    }));
  }
  edit(id: string, action: Mutation) {
    return this.lock(id, async () => {
      const profile = await this.draft(id);
      return this.save(profile, action, await this.runtime(profile.revision));
    });
  }
  update(id: string, info: { name: string; description: string; expectedRevision?: string; harnesses?: AgentHarnesses<AgentHarnessInput> }) {
    return this.lock(id, async () => {
      const profile = await this.draft(id);
      if (info.expectedRevision !== undefined) checkRevision(profile, info.expectedRevision);
      const previous = await this.runtime(profile.revision);
      const runtime = info.harnesses ? this.configureHarnesses(info.harnesses, previous) : previous;
      if (info.harnesses && profile.centralModelDefaults) {
        for (const kind of harnessKinds) {
          const override = profile.centralModelDefaults[kind];
          const entry = runtime?.harnesses[kind];
          if (override && (!entry || kind === 'claude-code' && !harnessModels(entry).includes(override)))
            throw new HttpError(409, '请先恢复该引擎的集中会话默认模型，再禁用引擎或移除模型');
        }
      }
      return this.save({ ...profile, name: info.name, description: info.description }, async () => {}, runtime);
    });
  }
  private configureHarnesses(input: AgentHarnesses<AgentHarnessInput>, previous?: StoredAgentHarnesses) {
    if (!this.credentials) throw new HttpError(503, 'Agent 凭据加密尚未初始化');
    return this.credentials.configure(input, previous);
  }
  setCoCellSkill(id: string, enabled: boolean, expectedRevision: string) {
    return this.lock(id, async () => {
      const profile = await this.draft(id);
      checkRevision(profile, expectedRevision);
      return this.save({ ...profile, coCellSkillEnabled: enabled }, async () => {}, await this.runtime(profile.revision));
    });
  }
  bindSkill(agentId: string, input: { skillId: string; revision?: string; expectedRevision: string }): Promise<AgentProfile> {
    const { skillId, expectedRevision, revision } = input;
    return this.changeSkillBinding(agentId, skillId, expectedRevision, async (catalog, binding) =>
      revision ?? binding?.revision ?? (await catalog.get(skillId)).revision);
  }
  updateSkill(agentId: string, skillId: string, expectedRevision: string): Promise<AgentProfile> {
    return this.changeSkillBinding(agentId, skillId, expectedRevision, async (catalog, binding) => {
      if (!binding) throw new HttpError(404, 'Agent 未绑定此 Skill');
      return (await catalog.get(skillId)).revision;
    });
  }
  private changeSkillBinding(agentId: string, skillId: string, expectedRevision: string,
    select: (catalog: Pick<SkillCatalog, 'get'>, binding?: SkillBinding) => Promise<string>): Promise<AgentProfile> {
    return this.lock(agentId, async () => {
      const profile = await this.draft(agentId);
      checkRevision(profile, expectedRevision);
      if (skillId.startsWith('builtin:')) throw new HttpError(403, '内置 Skill 由 Harness 管理');
      const catalog = this.skillCatalog();
      const existing = profile.skillBindings.find(binding => binding.skillId === skillId);
      const revision = await select(catalog, existing);
      if (existing?.revision === revision) return this.describeProfile(profile);
      const binding = { skillId, revision };
      const skillBindings = [...profile.skillBindings.filter(binding => binding.skillId !== skillId), binding];
      return this.save({ ...profile, skillBindings }, async () => {}, await this.runtime(profile.revision),
        { addedBindings: existing ? [] : [binding] });
    });
  }
  unbindSkill(agentId: string, skillId: string, expectedRevision: string): Promise<AgentProfile> {
    return this.lock(agentId, async () => {
      const profile = await this.draft(agentId);
      checkRevision(profile, expectedRevision);
      const skillBindings = profile.skillBindings.filter(binding => binding.skillId !== skillId);
      if (skillBindings.length === profile.skillBindings.length) throw new HttpError(404, 'Agent 未绑定此 Skill');
      return this.save({ ...profile, skillBindings }, async () => {}, await this.runtime(profile.revision), { rebuildSkills: true });
    });
  }
  private async writeRecord(path: string, value: unknown, mode: number) {
    const next = path + '.' + randomUUID();
    try {
      await writeFile(next, JSON.stringify(value), { flag: 'wx', mode });
      await rename(next, path);
    } finally {
      await rm(next, { force: true });
    }
  }
  private async composeSkills(assets: string, bindings: SkillBinding[]) {
    const names = new Set<string>();
    const skills: AgentSkill[] = [];
    for (const binding of bindings) {
      const snapshot = await this.skillCatalog().snapshot(binding.skillId, binding.revision);
      if (names.has(snapshot.name)) throw new HttpError(409, 'Agent 已绑定同名 Skill');
      names.add(snapshot.name);
      for (const file of snapshot.files) {
        const location = join(assets, 'skills', snapshot.name, file.path);
        await mkdir(dirname(location), { recursive: true });
        await writeFile(location, file.bytes, { flag: 'wx', mode: 0o644 });
        if (file.executable) await chmod(location, 0o755);
      }
      skills.push(await this.describeBinding(binding, snapshot));
    }
    return skills;
  }
  private async save(profile: AgentDraft, action: Mutation, runtime?: StoredAgentHarnesses,
    { rebuildSkills = profile.skillBindings.length > 0, addedBindings = [] }: { rebuildSkills?: boolean; addedBindings?: SkillBinding[] } = {}) {
    if (profile.release) throw new HttpError(409, 'Agent Release 不可编辑，请构建新版本');
    const temp = await mkdtemp(join(this.root, '.edit-')),
      assets = join(temp, 'assets');
    try {
      await mkdir(assets, { mode: 0o755 });
      if (profile.revision) {
        const previous = this.assets(profile.revision);
        const previousSkills = join(previous, 'skills');
        await cp(previous, assets, { recursive: true, filter: path => !rebuildSkills || path !== previousSkills });
      }
      await action(assets);
      const agentYaml = join(assets, 'agent.yaml');
      // Replace the staged entry so user-supplied links and mode bits cannot affect the release.
      await rm(agentYaml, { recursive: true, force: true });
      await writeFile(agentYaml, stringifyYaml(parseYaml(await readFile(deploymentManifest, 'utf8'))), { flag: 'wx', mode: 0o644 });
      const skillBindings = [...profile.skillBindings].sort(compareBindings);
      const skills = await this.composeSkills(assets, skillBindings);
      for (const name of ['docs', 'skills']) await mkdir(join(assets, name), { recursive: true });
      if (!profile.revision && !(await exists(join(assets, 'AGENTS.md'))))
        await writeFile(join(assets, 'AGENTS.md'), '');
      const marker = join(assets, disabledSkillMarker);
      if (profile.coCellSkillEnabled) await rm(marker, { force: true });
      else await writeFile(marker, 'disabled\n');
      const files = await assetFiles(assets, true);
      for (const skill of await readdir(join(assets, 'skills'), { withFileTypes: true })) {
        if (
          !skill.isDirectory() ||
          !skillName.test(skill.name) ||
          !files.some((f) => f.path === 'skills/' + skill.name + '/SKILL.md')
        )
          throw new HttpError(422, '每个 skill 需要 skills/<名称>/SKILL.md');
      }
      const models = agentModelAsset(runtime);
      if (models) files.push(models);
      const manifest = files.map((f) => [f.path, f.executable, digest(f.bytes)]);
      const bindings = skills.map(skill => [skill.skillId, skill.revision, skill.name]);
      const revision = digest(JSON.stringify(bindings.length > 0 ? { files: manifest, runtime, bindings }
        : runtime ? { files: manifest, runtime } : manifest));
      const dest = dirname(this.assets(revision));
      await this.publish?.(revision, files);
      if (!(await exists(dest))) {
        if (runtime) await writeFile(join(temp, 'runtime.json'), JSON.stringify(runtime), { mode: 0o600, flag: 'wx' });
        await chmod(temp, 0o755);
        try {
          await rename(temp, dest);
        } catch (e) {
          if (!(await exists(dest))) throw e;
        }
      }
      profile = { ...profile, revision, skillBindings };
      const result = this.publicProfile(profile, skills, runtime ?? await this.runtime(revision));
      const { coCellSkillEnabled: _enabled, ...metadata } = profile;
      const commit = () => this.writeRecord(this.record(profile.id), metadata, 0o644);
      if (addedBindings.length) {
        await this.lockSkillBindings(async () => {
          // OSS publication can overlap deletion. Recheck new references immediately before selecting the revision.
          for (const binding of addedBindings) await this.skillCatalog().get(binding.skillId, binding.revision);
          await commit();
        });
      } else await commit();
      return result;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import type { AgentHarnesses, AgentHarnessInput, AgentProfile, AgentSkill } from '../../protocol/agent-profile-types.js';
import type { AgentKind } from '../../protocol/types.js';
import { AgentHarnessCredentials, agentModelAsset, publicHarnesses, sameClaudeConnection, type AgentModelDiscoveryInput, type StoredAgentHarnesses } from './agent-harnesses.js';
import type { ModelService } from '../models/service.js';
import { SharedFiles } from './service.js';
import { maxBytes, maxFiles, skillName, type AssetFile } from './github-skill.js';
import { skillDescription, type SkillCatalog } from '../skills/catalog.js';
import { HttpError } from '../../util/errors.js';
import { anthropicBaseUrl } from '../models/service.js';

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
const validId = /^(?:default|[a-f0-9-]{36})$/;
const disabledSkillMarker = 'cocell-skill-disabled';
type SkillBinding = { skillId: string; revision: string };
type AgentRecord = Omit<AgentProfile, 'coCellSkillEnabled' | 'harnesses' | 'skills'> & { skillBindings: SkillBinding[] };
type AgentDraft = AgentRecord & Pick<AgentProfile, 'coCellSkillEnabled'>;
type BoundSkillMetadata = Pick<AgentSkill, 'name' | 'description' | 'source'>;
const compareBindings = (a: SkillBinding, b: SkillBinding) => a.skillId < b.skillId ? -1 : a.skillId > b.skillId ? 1 : 0;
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
  ) {
    this.root = join(shared, 'agents');
  }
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
    return { ...profile, coCellSkillEnabled: await this.coCellSkillEnabled(profile.revision) };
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
    return names.filter(name => name.endsWith('.json') && validId.test(name.slice(0, -5))).sort().map(name => name.slice(0, -5));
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
            if (await exists(source)) await cp(source, join(assets, name), { recursive: true });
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
  files(profile: Pick<AgentProfile, 'revision'>) {
    return new SharedFiles(this.assets(profile.revision), true);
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

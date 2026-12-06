import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import type { AgentHarnesses, AgentHarnessInput, AgentProfile, RemoteSkill } from '../../protocol/agent-profile-types.js';
import { AgentHarnessCredentials, agentModelAsset, publicHarnesses, sameClaudeConnection, type StoredAgentHarnesses } from './agent-harnesses.js';
import type { ModelService } from '../models/service.js';
import { SharedFiles } from './service.js';
import { fetchGithubSkill, maxBytes, maxFiles, skillName, type AssetFile } from './github-skill.js';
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
type AgentRecord = Omit<AgentProfile, 'coCellSkillEnabled' | 'harnesses'>;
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
type Mutation = (assets: string, profile: AgentProfile) => Promise<void>;
export class AgentProfiles {
  readonly root: string;
  constructor(
    private shared: string,
    private coordinator: SharedCoordinator = new MemoryCoordinator(),
    private publish?: (revision: string, files: AssetFile[]) => Promise<void>,
    private credentials?: AgentHarnessCredentials,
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
    return profile;
  }
  async get(id: string): Promise<AgentProfile> {
    const profile = await this.readRecord(id);
    return { ...profile, coCellSkillEnabled: await this.coCellSkillEnabled(profile.revision),
      harnesses: publicHarnesses(await this.runtime(profile.revision)) };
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
      const profile = await this.get('default');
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
  async discoverClaudeModels(input: Pick<AgentHarnessInput, 'endpoint' | 'authMode' | 'credential'>, id?: string) {
    if (!this.credentials) throw new HttpError(503, 'Agent 凭据加密尚未初始化');
    const previous = id ? await this.profileRuntime(id) : undefined;
    return this.credentials.discoverClaudeModels(input, previous);
  }
  async coCellSkillEnabled(revision: string): Promise<boolean> {
    return !(await exists(join(this.assets(revision), disabledSkillMarker)));
  }
  async list(): Promise<AgentProfile[]> {
    const names = await readdir(join(this.root, 'profiles'));
    return Promise.all(
      names
        .filter((n) => n.endsWith('.json') && validId.test(n.slice(0, -5)))
        .sort()
        .map((n) => this.get(n.slice(0, -5))),
    );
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
        { id: 'default', name: '默认 Agent', description: '', revision: '', remoteSkills: [], coCellSkillEnabled: true },
        async (assets) => {
          for (const name of ['AGENTS.md', 'docs', 'skills']) {
            const source =
              bundled && (await exists(join(bundled, name))) ? join(bundled, name) : join(this.shared, name);
            if (await exists(source)) await cp(source, join(assets, name), { recursive: true });
          }
        },
      );
    });
  }
  create(name: string, description: string, source?: string, coCellSkillEnabled?: boolean, harnesses?: AgentHarnesses<AgentHarnessInput>) {
    return this.lock('create', async () => {
      const previous = source ? await this.get(source) : undefined;
      const runtime = harnesses && this.configureHarnesses(harnesses);
      return this.save(
        {
          id: randomUUID(),
          name,
          description,
          revision: previous?.revision ?? '',
          remoteSkills: previous?.remoteSkills ?? [],
          coCellSkillEnabled: coCellSkillEnabled ?? previous?.coCellSkillEnabled ?? true,
        },
        async () => {},
        runtime,
      );
    });
  }
  files(profile: AgentProfile) {
    return new SharedFiles(this.assets(profile.revision), true, undefined, true);
  }
  edit(id: string, action: Mutation) {
    return this.lock(id, async () => {
      const profile = await this.get(id);
      return this.save(profile, action, await this.runtime(profile.revision));
    });
  }
  update(id: string, info: { name: string; description: string; expectedRevision?: string; harnesses?: AgentHarnesses<AgentHarnessInput> }) {
    return this.lock(id, async () => {
      const profile = await this.get(id);
      if (info.expectedRevision !== undefined && profile.revision !== info.expectedRevision)
        throw new HttpError(409, 'Agent 已修改，请刷新后重试');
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
    return this.edit(id, async (_, profile) => {
      if (profile.revision !== expectedRevision) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
      profile.coCellSkillEnabled = enabled;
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
  private async save(profile: AgentProfile, action: Mutation, runtime?: StoredAgentHarnesses) {
    const temp = await mkdtemp(join(this.root, '.edit-')),
      assets = join(temp, 'assets');
    try {
      await mkdir(assets, { mode: 0o755 });
      if (profile.revision) await cp(this.assets(profile.revision), assets, { recursive: true });
      await action(assets, profile);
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
      const revision = digest(JSON.stringify(runtime ? { files: manifest, runtime } : manifest));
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
      profile.revision = revision;
      const { coCellSkillEnabled: _enabled, harnesses: _harnesses, ...metadata } = profile;
      await this.writeRecord(this.record(profile.id), metadata, 0o644);
      profile.harnesses = publicHarnesses(runtime ?? await this.runtime(revision));
      return profile;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  async importSkill(id: string, source: Omit<RemoteSkill, 'commit'>, expected: string) {
    if ((await this.get(id)).revision !== expected) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
    const imported = await fetchGithubSkill(source);
    return this.edit(id, async (assets, profile) => {
      if (profile.revision !== expected) throw new HttpError(409, 'Agent 已修改，请刷新后重试');
      const dir = join(assets, 'skills', source.name);
      const previous = profile.remoteSkills.find((s) => s.name === source.name);
      if (!previous && (await exists(dir))) throw new HttpError(409, '同名本地 skill 已存在');
      await rm(dir, { recursive: true, force: true });
      for (const f of imported.files) {
        const path = join(dir, f.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, f.bytes, { mode: f.executable ? 0o755 : 0o644 });
      }
      profile.remoteSkills = [...profile.remoteSkills.filter((s) => s.name !== source.name), imported.source];
    });
  }
}

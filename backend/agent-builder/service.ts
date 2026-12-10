import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { AgentBuild, AgentBuildDraft, AgentBuilderOptions, AgentDockerBuild, AgentDraftInput, AgentDraftSummary } from '../../protocol/agent-builder.js';
import { parseAgentfile } from '../../util/agentfile.js';
import { HttpError, redactCredentials } from '../../util/errors.js';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import { harnessKinds, harnessModels, type StoredAgentHarnesses } from '../shared-files/agent-harnesses.js';
import type { AgentProfiles } from '../shared-files/agent-profiles.js';
import { resolveBuildSteps, type BuildSourceOptions, type PreparedStep } from './sources.js';
import { describeDraft, draftDigest, draftFilesInput, draftMetadata, freezeDraftFiles, legacyDraftFiles,
  modelSelection, type AgentDraftObjects } from './drafts.js';
import { parseModuleImports, resolveModules, type FrozenModule, type ModuleImport } from './modules.js';

export const draftInput = z.object({ name: z.string().trim().min(1).max(100), description: z.string().trim().max(500),
  agentfile: z.string().max(64 * 1024), models: modelSelection, multiAgent: z.boolean(),
  files: z.record(z.string().min(1).max(256), z.string()).refine(files => Object.keys(files).length <= 32 &&
    Object.values(files).reduce((size, value) => size + Buffer.byteLength(value), 0) <= 1024 * 1024, '指令文件总量限制为 1 MiB') }).strict();
const uuid = z.uuid();
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const moduleDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const assembly = z.object({
  modules: z.array(z.object({ alias: z.string().max(48), name: z.string().max(64), version: z.string().max(64),
    source: z.string().max(512), digest: moduleDigest })).min(1).max(8),
  configs: z.array(z.object({ path: z.string().max(64), digest: moduleDigest, sources: z.array(z.string().max(64)).max(9) })).max(6),
});
const pin = z.object({ kind: z.enum(['plugin', 'instructions', 'skill', 'docker']), source: z.string().min(1).max(2048),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), version: z.string().max(256).optional() });
const workerInfo = z.object({ seenAt: z.iso.datetime({ offset: true }),
  bases: z.array(z.object({ name: z.string().max(128), digest: revision })).max(256), marketplaces: z.array(z.string().max(64)).max(256),
  fileDrafts: z.boolean().optional(), moduleImports: z.boolean().optional(), dockerBuilds: z.boolean().optional() });
const workerStatus = z.object({ state: z.enum(['running', 'publishing', 'failed', 'succeeded']), logs: z.array(z.string().max(4096)).max(1024),
  harnessRevision: revision.optional(), releaseDigest: revision.optional(), publicationInode: z.string().regex(/^\d{1,20}$/).optional(),
  pins: z.array(pin).max(65).optional(), assembly: assembly.optional(), error: z.string().max(4096).optional() });
const heartbeatWindow = 15 * 60_000;
const jobTimeout = 45 * 60_000;
const timeoutError = '隔离构建超时（45 分钟），请检查 worker 日志';
const cancelledError = '隔离构建请求已取消';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
async function read<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch (error) { if (!missing(error)) throw error; }
}
async function save(path: string, value: unknown) {
  const temp = path + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}
// Linux flock locks the inherited open file description. Closing the Node handle releases it even on process death.
async function tryPublicationLock(fd: number) {
  const child = spawn('/usr/bin/flock', ['-n', '-E', '75', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000, killSignal: 'SIGKILL',
  });
  const [code] = await once(child, 'exit');
  if (code === 75) return false;
  if (code !== 0) throw new Error('无法检查隔离构建发布锁');
  return true;
}
const files = async (dir: string) => (await readdir(dir)).filter(name => name.endsWith('.json') && uuid.safeParse(name.slice(0, -5)).success);
const failure = (e: unknown) => redactCredentials(e instanceof Error ? e.message : '构建失败').slice(0, 2048);
interface Job {
  build: AgentBuild; draft: AgentBuildDraft; base: string; baseDigest: string; runtime: StoredAgentHarnesses;
  prepared?: boolean; draftDigest?: string; moduleImports?: ModuleImport[]; docker?: AgentDockerBuild;
}
type DraftPointer = AgentDraftSummary & { digest: string; profileRevision?: string };
const draftKey = (id: string, version: string) => `agents/drafts/${uuid.parse(id)}/revisions/${uuid.parse(version)}.json`;

/** The API freezes inputs and publishes profile metadata. Only the independent worker can publish a Harness. */
export class AgentBuilder {
  private root: string;
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  constructor(private profiles: AgentProfiles, private sources: BuildSourceOptions, private spool?: string,
    private coordinator: SharedCoordinator = new MemoryCoordinator(), private draftObjects?: AgentDraftObjects) {
    this.root = join(profiles.root, 'builder');
  }
  async init() {
    for (const dir of ['drafts', 'pending', 'finished', 'history']) await mkdir(join(this.root, dir), { recursive: true, mode: 0o700 });
  }
  start(onError: (error: unknown) => void) {
    if (!this.spool || this.timer) return;
    const tick = () => { void this.reconcile().catch(onError); };
    this.timer = setInterval(tick, 1500);
    this.timer.unref();
    tick();
  }
  async close() { clearInterval(this.timer); await this.active; }
  private path(dir: string, id: string) { return join(this.root, dir, uuid.parse(id) + '.json'); }
  async options(): Promise<AgentBuilderOptions> {
    const info = this.spool && await read(join(this.spool, 'worker.json'));
    const worker = info ? workerInfo.parse(info) : undefined;
    const runtime = await this.profiles.profileRuntime('default');
    const models: AgentBuilderOptions['models'] = {};
    for (const kind of harnessKinds) {
      const entry = runtime?.harnesses[kind];
      if (entry) models[kind] = harnessModels(entry);
    }
    return { models, bases: worker?.bases ?? [], marketplaces: worker?.marketplaces ?? [], draftStorageConfigured: Boolean(this.draftObjects),
      fileDrafts: worker?.fileDrafts ?? false,
      moduleImports: worker?.moduleImports ?? false,
      dockerBuilds: Boolean(worker?.dockerBuilds && this.profiles.releaseOssConfigured),
      configured: Boolean(worker && Math.abs(Date.now() - Date.parse(worker.seenAt)) < heartbeatWindow) };
  }
  private async pointer(id: string) {
    const value = await read<DraftPointer | AgentBuildDraft>(this.path('drafts', id));
    if (!value) throw new HttpError(404, 'Agent 草稿不存在');
    return value;
  }
  private oss() {
    if (!this.draftObjects) throw new HttpError(503, 'Agent 草稿 OSS 尚未配置');
    return this.draftObjects;
  }
  private async readDraft(pointer: DraftPointer | AgentBuildDraft): Promise<AgentBuildDraft> {
    const { id, version } = pointer;
    if (!('digest' in pointer)) return { ...pointer, files: legacyDraftFiles(pointer) };
    const bytes = await this.oss().get(draftKey(id, version));
    if (draftDigest(bytes) !== pointer.digest) throw new HttpError(502, 'Agent 草稿内容与 OSS 摘要不符');
    return describeDraft(id, version, draftFilesInput.parse(JSON.parse(bytes.toString())));
  }
  async draft(id: string) { return this.readDraft(await this.pointer(id)); }
  async drafts(): Promise<AgentDraftSummary[]> {
    return Promise.all((await files(join(this.root, 'drafts'))).map(async filename => {
      const { id, version, name } = await this.pointer(filename.slice(0, -5));
      return { id, version, name };
    }));
  }
  private async checkVersion(id: string, version?: string) {
    const pointer = await this.pointer(id);
    if (pointer.version !== version) throw new HttpError(409, '草稿已修改，请刷新后重试');
    return pointer;
  }
  async save(input: AgentDraftInput, existing?: string, expected?: string) {
    return this.saveFiles(legacyDraftFiles(draftInput.parse(input)), existing, expected);
  }
  async saveFiles(files: Record<string, string>, existing?: string, expected?: string, profileRevision?: string) {
    const bytes = freezeDraftFiles(files);
    const id = existing ?? randomUUID();
    return this.coordinator.run('builder-draft:' + uuid.parse(id), async () => {
      const previous = existing ? await this.checkVersion(id, expected) : undefined;
      const inherited = previous && 'digest' in previous ? previous.profileRevision : profileRevision;
      const version = randomUUID();
      const draft = describeDraft(id, version, files);
      await this.oss().put(draftKey(id, version), bytes);
      await save(this.path('drafts', id), { id, version, name: draft.name, digest: draftDigest(bytes), profileRevision: inherited } satisfies DraftPointer);
      return draft;
    });
  }
  async importProfile(id: string) {
    const profile = await this.profiles.get(id);
    const files = await this.profiles.draftSnapshot(profile);
    const { bases } = await this.options();
    const models = Object.fromEntries(harnessKinds.flatMap(kind => {
      const entry = profile.harnesses?.[kind];
      return entry ? [[kind, entry.model]] : [];
    }));
    return this.saveFiles({ ...legacyDraftFiles({ name: profile.name, description: profile.description,
      models, multiAgent: false, files: {}, agentfile: bases[0] ? `FROM ${bases[0].name}\n` : '# FROM <Harness>\n' }),
      ...files }, undefined, undefined, profile.revision);
  }
  async build(draftId: string, version: string, requestId?: string): Promise<AgentBuild> {
    const id = uuid.parse(requestId ?? randomUUID());
    return this.coordinator.run('builder-submit:' + id, async () => {
      const existing = await this.findBuild(id);
      if (existing) {
        if (existing.draftId !== draftId || existing.draftVersion !== version) throw new HttpError(409, '该构建请求 ID 已用于其他草稿版本');
        return existing;
      }
      return this.enqueue(id, draftId, version);
    });
  }
  private async enqueue(id: string, draftId: string, version: string): Promise<AgentBuild> {
    const pointer = await this.checkVersion(draftId, version);
    const draft = await this.readDraft(pointer);
    const sourceDigest = 'digest' in pointer ? pointer.digest : undefined;
    const metadata = sourceDigest ? draftMetadata(draft.files) : undefined;
    if (metadata) {
      const { name, description, models, multiAgent } = metadata;
      Object.assign(draft, { name, description, models, multiAgent });
    }
    const docker = metadata?.build?.mode === 'docker' ? metadata.build : undefined;
    const moduleImports = parseModuleImports(draft.files['imports.yaml']);
    const options = await this.options();
    if (!options.configured) throw new HttpError(503, '隔离构建 worker 未连接');
    if (sourceDigest && !options.fileDrafts) throw new HttpError(503, '隔离构建 worker 尚不支持文件草稿');
    if (moduleImports.length && (!sourceDigest || !options.moduleImports)) throw new HttpError(503, '隔离构建 worker 尚不支持模块导入');
    if (docker && !options.dockerBuilds) throw new HttpError(503, 'Docker 构建 Worker 或 Release OSS 尚未配置');
    let spec: ReturnType<typeof parseAgentfile>;
    try {
      if (docker && !draft.agentfile.trim()) throw new Error('Docker 构建需要 Draft 根目录的 Agentfile');
      spec = docker ? { base: docker.base, steps: [] } : parseAgentfile(draft.agentfile);
    } catch (error) { throw new HttpError(422, failure(error)); }
    const base = options.bases.find(b => b.name === spec.base);
    if (!base) throw new HttpError(422, '基础 Harness 尚未登记');
    for (const step of spec.steps) {
      if (step.kind === 'plugin' && (!draft.models['claude-code'] || !options.marketplaces.includes(step.source.split('@')[1])))
        throw new HttpError(422, '插件需要已启用的 Claude Code 和已登记的 Marketplace');
    }
    if (!Object.keys(draft.models).length || (draft.multiAgent && !draft.models.codex)) throw new HttpError(422, '至少启用一个引擎，多 Agent 需要 Codex');
    const channels = 'digest' in pointer && pointer.profileRevision
      ? await this.profiles.runtime(pointer.profileRevision) : await this.profiles.profileRuntime('default');
    const runtime: StoredAgentHarnesses = { harnesses: {} };
    for (const kind of harnessKinds) {
      const selected = draft.models[kind];
      if (!selected) continue;
      const channel = channels?.harnesses[kind];
      if (!channel || !harnessModels(channel).includes(selected)) throw new HttpError(422, '所选模型不在当前 Agent 通道中');
      runtime.harnesses[kind] = { ...channel, model: selected, models: [selected] };
    }
    const build: AgentBuild = { id, draftId, draftVersion: version, createdAt: new Date().toISOString(), status: 'queued', logs: ['已固定草稿、基础 Harness 和模型配置'] };
    const job: Job = { build, draft, base: base.name, baseDigest: base.digest, runtime, draftDigest: sourceDigest, moduleImports, docker };
    const history = join(this.root, 'history', draftId);
    await mkdir(history, { recursive: true, mode: 0o700 });
    await writeFile(join(history, id + '.json'), '{}', { mode: 0o600 });
    await save(this.path('pending', build.id), job);
    return build;
  }
  private async findBuild(id: string) {
    const result = await read<AgentBuild>(this.path('finished', id));
    if (result) return result;
    const job = await read<Job>(this.path('pending', id));
    if (job) return job.build;
    return read<AgentBuild>(this.path('finished', id));
  }
  async getBuild(id: string): Promise<AgentBuild> {
    const build = await this.findBuild(id);
    if (!build) throw new HttpError(404, 'Agent 构建不存在');
    return build;
  }
  async builds(draftId: string) {
    await this.pointer(draftId);
    const names = await files(join(this.root, 'history', draftId)).catch(error => { if (missing(error)) return []; throw error; });
    const builds: AgentBuild[] = [];
    for (const name of names) {
      const build = await this.findBuild(name.slice(0, -5));
      // Enqueuing publishes the pending record after the history entry.
      if (build?.draftId === draftId) builds.push(build);
    }
    return builds.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  reconcile(): Promise<void> {
    this.active ??= this.scan().finally(() => { this.active = undefined; });
    return this.active;
  }
  private async scan() {
    if (!this.spool) return;
    let firstError: unknown;
    for (const file of await files(join(this.root, 'pending'))) {
      const id = file.slice(0, -5);
      try { await this.coordinator.tryRun('agent-build:' + id, () => this.advance(id, this.spool!)); }
      catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  }
  private async workerState(dir: string, cancel = false): Promise<z.infer<typeof workerStatus> | undefined> {
    const requestPath = join(dir, 'request.json');
    const cancelledPath = join(dir, 'cancelled.json');
    const stoppedPath = join(dir, 'stopped.json');
    const readStatus = async () => {
      const raw = await read(join(dir, 'status.json')).catch(error => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (raw === undefined) return;
      const parsed = workerStatus.safeParse(raw);
      return parsed.success ? parsed.data : { state: 'running' as const, logs: ['隔离构建状态格式无效，等待 worker 恢复'] };
    };
    const status = await readStatus();
    if (status?.state === 'succeeded' || status?.state === 'failed') return status;
    const input = await stat(requestPath).catch(error => { if (!missing(error)) throw error; });
    if (!input) {
      const latest = await readStatus();
      if (latest?.state === 'succeeded' || latest?.state === 'failed') return latest;
      const cancelled = await stat(cancelledPath).catch(error => { if (!missing(error)) throw error; });
      return { state: 'failed', logs: latest?.logs ?? [], error: cancelled ? timeoutError : cancelledError };
    }
    const expired = Date.now() - input.mtimeMs >= jobTimeout;
    if (!cancel && !expired && status?.state !== 'publishing') return status;
    const handle = await open(requestPath, constants.O_RDWR | constants.O_NOFOLLOW);
    try {
      if (!await tryPublicationLock(handle.fd)) return status;
      // Re-read inside the same lock as the publisher's final rename and terminal acknowledgement.
      const latest = await readStatus();
      if (latest?.state === 'succeeded' || latest?.state === 'failed') return latest;
      if (latest?.state === 'publishing' && latest.harnessRevision && latest.publicationInode
          && await this.profiles.hasPublishedHarness(latest.harnessRevision, latest.publicationInode, basename(dir), latest.releaseDigest)) {
        // Rename won the cancellation lock. Let the publisher finish sealing a missing record, even after expiry.
        if (await this.profiles.hasSealedRelease(latest.releaseDigest)) return { ...latest, state: 'succeeded' };
        return latest;
      }
      if (!cancel && !expired) return latest;
      await rename(requestPath, cancel ? stoppedPath : cancelledPath);
      return { state: 'failed', logs: latest?.logs ?? [], error: cancel ? cancelledError : timeoutError };
    } finally { await handle.close(); }
  }
  async cancelBuild(id: string): Promise<AgentBuild> {
    return this.coordinator.run('agent-build:' + id, async () => {
      const build = await this.getBuild(id);
      if (build.status === 'cancelled') return build;
      if (!this.spool || build.status === 'failed' || build.status === 'succeeded') throw new HttpError(409, '该构建已结束');
      const dir = join(this.spool, id);
      const status = await this.workerState(dir, true);
      if (status?.state !== 'failed' || status.error !== cancelledError) throw new HttpError(409, '构建正在发布或已结束');
      build.status = 'cancelled';
      build.logs = [...build.logs, cancelledError];
      await save(this.path('finished', id), build);
      await this.advance(id, this.spool);
      return build;
    });
  }
  private async advance(id: string, spool: string) {
    const pending = this.path('pending', id);
    const dir = join(spool, id);
    const clearInput = async () => {
      // Remove input before the terminal status, so a polling worker cannot claim this job again.
      await rm(join(dir, 'request.json'), { force: true });
      await rm(join(dir, 'publication.json'), { force: true });
      await rm(join(dir, 'status.json'), { force: true });
      await rm(join(dir, 'cancelled.json'), { force: true });
      await rm(join(dir, 'stopped.json'), { force: true });
      await rmdir(dir).catch(error => { if (!missing(error) && error.code !== 'ENOTEMPTY') throw error; });
      await rm(pending, { force: true });
    };
    if (await read(this.path('finished', id))) { await clearInput(); return; }
    const job = await read<Job>(pending);
    if (!job) return;
    const headline = ['已固定草稿、基础 Harness 和模型配置', '输入已就绪，等待隔离 worker'];
    const { draft, build } = job;
    const finish = async () => {
      await save(this.path('finished', id), build);
      await clearInput();
    };
    const fail = (error: unknown) => {
      build.status = 'failed'; build.error = failure(error); build.logs.push(build.error);
      return finish();
    };
    if (!job.prepared) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, 'request.json');
      if (await stat(join(dir, 'stopped.json')).catch(error => { if (!missing(error)) throw error; })) {
        build.status = 'cancelled';
        build.logs.push(cancelledError);
        return finish();
      }
      if (!await read(path)) {
        let steps: PreparedStep[];
        let modules: FrozenModule[];
        try {
          steps = job.docker ? [] : await resolveBuildSteps(parseAgentfile(draft.agentfile).steps, draft.files, this.sources);
          modules = await resolveModules(job.moduleImports ?? [], this.sources.modules);
        }
        catch (error) { return fail(error); }
        const publication = { name: draft.name, description: draft.description, agentfile: draft.agentfile,
          runtime: JSON.stringify(job.runtime) };
        await save(join(dir, 'publication.json'), publication);
        const publicationDigest = createHash('sha256').update(JSON.stringify(publication)).digest('hex');
        const frozen = job.draftDigest ? { draftDigest: job.draftDigest,
          draftFiles: JSON.parse(freezeDraftFiles(draft.files).toString()) } : {};
        await save(path, { base: job.base, baseDigest: job.baseDigest, steps, models: draft.models, multiAgent: draft.multiAgent,
          publicationDigest, ...frozen, ...(job.docker ? { docker: job.docker } : {}), ...(modules.length ? { modules } : {}) });
      }
      job.prepared = true;
      build.logs = headline;
      await save(pending, job);
    }
    // Coordination and storage faults leave the request pending for reconciliation.
    const status = await this.workerState(dir);
    if (!status) return;
    const logs = [...headline, ...status.logs.map(line => redactCredentials(line))];
    if (status.state === 'running' || status.state === 'publishing') {
      if (build.status !== 'running' || JSON.stringify(build.logs) !== JSON.stringify(logs)) {
        build.status = 'running'; build.logs = logs;
        await save(pending, job);
      }
      return;
    }
    build.logs = logs;
    if (status.state === 'failed') {
      if (status.error === cancelledError) {
        build.status = 'cancelled';
        build.logs.push(cancelledError);
        return finish();
      }
      return fail(new Error(status.error || '隔离构建失败'));
    }
    if (!status.harnessRevision || !status.pins) return fail(new Error('构建器没有返回完整的 Release'));
    const input = await read<{ steps: PreparedStep[] }>(join(dir, 'request.json'));
    const pins = status.pins;
    const dockerPin = pins[0];
    if (job.docker ? (!input || dockerPin?.kind !== 'docker' || dockerPin.source !== 'release' ||
        dockerPin.version !== undefined || pins.slice(1).some(pin => pin.kind !== 'plugin' || !pin.version))
      : (!input || input.steps.length !== pins.length || input.steps.some((s, i) => {
      const result = pins[i];
      return s.kind !== result.kind || s.source !== result.source
        || (s.kind === 'plugin' ? !result.version : s.pin.digest !== result.digest || s.pin.version !== result.version);
    }))) return fail(new Error('构建器返回的依赖锁与 Agentfile 不一致'));
    const imports = job.moduleImports ?? [];
    if (imports.length !== (status.assembly?.modules.length ?? 0) || imports.some(({ alias, source }, index) => {
      const resolved = status.assembly!.modules[index];
      return resolved.alias !== alias || resolved.source !== source || resolved.digest !== source.split('@')[1];
    })) return fail(new Error('构建器返回的模块锁与 imports.yaml 不一致'));
    try {
      const profile = await this.profiles.publishRelease(draft.name, draft.description, job.runtime, {
        harnessRevision: status.harnessRevision, base: job.base, baseDigest: job.baseDigest,
        agentfile: draft.agentfile, multiAgent: draft.multiAgent, models: draft.models, pins: status.pins,
        draftDigest: job.draftDigest, assembly: status.assembly, ...(job.docker ? { builder: 'docker' } : {}) });
      build.release = { id: profile.id, ...profile.release!, pins: status.pins };
      build.status = 'succeeded';
      build.logs.push('Release 已生成，可在项目中选择');
    } catch (error) {
      if ((error instanceof HttpError && error.status < 500) || missing(error) || (error instanceof Error && error.cause && missing(error.cause))) return fail(error);
      throw error;
    }
    await finish();
  }
}

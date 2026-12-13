import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { MemoryDetail, MemoryFileContent } from '../../protocol/memory-types.js';
import { CellboxError, type CellboxClient } from '../../packages/sandbox/src/providers/cellbox/client.js';
import { HttpError, redactCredentials } from '../../util/errors.js';
import { sandboxMounts } from '../../util/sandbox-mounts.js';
import type { SharedCoordinator, SharedLease } from '../infra/storage/coordination.js';
import type { WebStateStore } from '../infra/storage/web-state.js';
import type { Project, Session, Turn } from '../../protocol/types.js';
import { prepareMaterials, UnreadableHistoryError } from './materials.js';
import { CLAUDE_MATERIAL_HOME, prepareClaudeArchive, projectMaterialTurns } from '../conversation-materials/claude.js';
import { readMaterialContent } from '../conversation-materials/content.js';
import type { ConversationMaterials } from '../../protocol/conversation-materials-types.js';
import type { ConversationMaterialsService } from '../conversation-materials/service.js';
import { memoryRecord, type MemoryRepository, type StoredMemory } from './repository.js';

const DAY = 24 * 60 * 60 * 1000;
const terminal = new Set(['ready', 'failed', 'skipped']);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const notFound = (error: unknown) => (error as { status?: number }).status === 404 || (error as { code?: string }).code === 'NOT_FOUND';
type Client = Pick<CellboxClient, 'getBox' | 'getOperation' | 'createVolumeExport' | 'getVolumeExport' | 'downloadVolumeExport' | 'deleteVolumeExport'>;

interface Dependencies {
  repository: MemoryRepository;
  state: Pick<WebStateStore, 'listProjects' | 'listSessions' | 'getProject' | 'getSession'>;
  client?: Client;
  hostHistory?: (session: Session, signal: AbortSignal) => Promise<{ turns: Turn[]; updatedAt?: string }>;
  directory: string;
  coordinator?: SharedCoordinator;
  logger?: { write(event: Record<string, unknown>): void };
  prepare?: typeof prepareMaterials;
  materials?: ConversationMaterialsService;
}

// The existing source_box_id column stores either a Box ID or a namespaced Host binding.
function hostBinding(project: Project) {
  return project.runtimeId && project.workspaceId ? 'host:' + project.runtimeId + ':' + project.workspaceId : undefined;
}

const isHost = (record: StoredMemory) => record.sourceBoxId.startsWith('host:');

/** Read registered Host histories or export suspended disks. Never resume a Box. */
export class MemoryService {
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private lastScan = 0;

  constructor(private deps: Dependencies) {}

  private get client() {
    if (!this.deps.client) throw new Error('Cellbox 未配置');
    return this.deps.client;
  }

  list(offset: number, limit: number) { return this.deps.repository.list(offset, limit); }

  async detail(id: string): Promise<MemoryDetail> {
    const record = await this.requireRecord(id);
    return { record: memoryRecord(record), files: record.status === 'ready' ? record.files : [] };
  }

  async content(id: string, fileId: string, offset: number): Promise<MemoryFileContent> {
    const record = await this.requireRecord(id);
    const file = record.status === 'ready' && record.files.find(file => file.id === fileId);
    if (!file) throw new HttpError(404, '材料文件不存在');
    if (file.materialId && this.deps.materials) return this.deps.materials.content(file.materialId, file.path, offset);
    if (!/^(?:main|agent-[1-9]\d*)\/\d{3,}\.md$/.test(file.path)) throw new Error('Invalid memory file metadata');
    if (!record.artifactId || !/^[a-f\d-]{36}$/i.test(record.artifactId)) throw new Error('Invalid memory artifact metadata');
    return readMaterialContent(join(this.directory(record), 'artifacts', record.artifactId), file.path, offset, file.byteLength);
  }

  async retry(id: string, updatedAt: string) {
    const record = await this.requireRecord(id);
    const retryable = ['failed', 'ready'].includes(record.status) || (isHost(record) && record.status === 'skipped');
    if (!retryable || record.updatedAt !== updatedAt)
      throw new HttpError(409, '任务已变化，请刷新后重试');
    record.status = 'queued';
    delete record.error;
    // A known export is observed and removed before another attempt starts.
    if (!record.exportOperationId && !record.exportId) delete record.exportRequestedAt;
    await this.deps.repository.save(record);
  }

  start() {
    if (this.timer || this.running || this.controller.signal.aborted) return;
    const tick = () => {
      this.timer = undefined;
      void this.runOnce().catch(error => this.log('memory.worker_failed', error)).finally(() => {
        if (!this.controller.signal.aborted) {
          this.timer = setTimeout(tick, 5_000);
          this.timer.unref();
        }
      });
    };
    tick();
  }

  /** Shared lock prevents two API replicas from parsing or publishing the same source. */
  runOnce(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.work().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async work() {
    const lease = await this.deps.coordinator?.tryAcquire('memory:worker');
    if (this.deps.coordinator && !lease) return;
    const signal = lease ? AbortSignal.any([this.controller.signal, lease.signal]) : this.controller.signal;
    const assertActive = () => { signal.throwIfAborted(); lease?.assertHeld(); };
    try {
      assertActive();
      if (Date.now() - this.lastScan >= 60_000) {
        await this.enqueue(signal);
        this.lastScan = Date.now();
      }
      const pending = await this.deps.repository.pending();
      // Sessions in one Box share a volume. Finish existing exports before starting another.
      const busyBoxes = new Set(pending.filter(record => record.status !== 'queued' || record.exportOperationId || record.exportId)
        .map(record => record.sourceBoxId));
      for (const record of pending) {
        assertActive();
        if (!isHost(record) && !this.deps.client) continue;
        if (!isHost(record) && record.status === 'queued' && !record.exportOperationId && !record.exportId) {
          if (busyBoxes.has(record.sourceBoxId)) continue;
          busyBoxes.add(record.sourceBoxId);
        }
        try {
          if (terminal.has(record.status) || record.status === 'queued' && (record.exportOperationId || record.exportId)) {
            await this.cleanup(record, signal, lease ?? undefined);
            continue;
          }
          if (record.status === 'queued') await this.begin(record, signal, assertActive);
          else await this.finish(record, signal, assertActive);
        } catch (error) {
          assertActive();
          if (isHost(record) && error instanceof UnreadableHistoryError) {
            this.log('memory.source_unavailable', error, record.id);
            record.status = 'skipped';
            await this.deps.repository.save(record);
            continue;
          }
          // A simultaneous manual retry or another owner must not be overwritten.
          if (error instanceof HttpError && error.status === 409) continue;
          if (terminal.has(record.status)) { this.log('memory.cleanup_failed', error, record.id); continue; }
          record.status = 'failed';
          record.error = redactCredentials(error instanceof Error ? error.message : String(error)).slice(0, 2000);
          await this.deps.repository.save(record);
          this.log('memory.cleaning_failed', error, record.id);
        }
      }
    } finally { await lease?.release(); }
  }

  private async enqueue(signal: AbortSignal) {
    const projects = new Map((await this.deps.state.listProjects()).map(project => [project.id, project]));
    const suspended = new Map<string, boolean>();
    for (const session of await this.deps.state.listSessions()) {
      signal.throwIfAborted();
      const project = session.projectId ? projects.get(session.projectId) : undefined;
      if (!project || project.removedAt || project.name.trim().toLowerCase() === 'system'
        || !['active', 'completed'].includes(project.status ?? 'active') || !session.threadId
        || session.status === 'running' || session.turns.some(turn => turn.status === 'running')
        || !Number.isFinite(Date.parse(session.updatedAt)) || Date.now() - Date.parse(session.updatedAt) < DAY) continue;
      const input = { projectId: project.id, projectName: project.name, sessionId: session.id,
        sessionTitle: session.title, sourceUpdatedAt: session.updatedAt, sourceThreadId: session.threadId };
      if (session.settings.executionMode === 'local') {
        const binding = hostBinding(project);
        if (binding && this.deps.hostHistory) await this.deps.repository.enqueue({ ...input, sourceBoxId: binding });
        continue;
      }
      if (!this.deps.client || session.settings.executionMode !== 'sandbox' || !project.sandbox
        || project.sandboxOperation && project.sandboxOperation.status !== 'succeeded'
        || project.sandboxBackup && project.sandboxBackup.status !== 'succeeded') continue;
      const boxId = project.sandbox.id;
      if (!suspended.has(boxId)) {
        try {
          const box = await this.deps.client.getBox(boxId, signal);
          suspended.set(boxId, box.phase === 'suspended' && !box.operationId);
        } catch (error) { signal.throwIfAborted(); this.log('memory.source_unavailable', error); suspended.set(boxId, false); }
      }
      if (suspended.get(boxId)) await this.deps.repository.enqueue({ ...input, sourceBoxId: boxId });
    }
  }

  private async source(record: StoredMemory) {
    const [session, project] = await Promise.all([this.deps.state.getSession(record.sessionId), this.deps.state.getProject(record.projectId)]);
    if (!session || !project || project.removedAt || project.name.trim().toLowerCase() === 'system'
      || !['active', 'completed'].includes(project.status ?? 'active')
      || (isHost(record) ? session.settings.executionMode !== 'local' || hostBinding(project) !== record.sourceBoxId
        : session.settings.executionMode !== 'sandbox' || project.sandbox?.id !== record.sourceBoxId)
      || session.projectId !== project.id || session.threadId !== record.sourceThreadId || session.updatedAt !== record.sourceUpdatedAt
      || session.status === 'running' || session.turns.some(turn => turn.status === 'running')) return undefined;
    return { session, project };
  }

  private async collectHost(record: StoredMemory, session: Session, runtimeId: string, signal: AbortSignal, assertActive: () => void) {
    if (!this.deps.hostHistory || !this.deps.materials) throw new Error('Host 记忆数据源未配置');
    let turns;
    try {
      const history = await this.deps.hostHistory(session, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
      if (history.updatedAt && Date.now() - Date.parse(history.updatedAt) < DAY) throw new Error('Host 对话最近仍有活动');
      turns = projectMaterialTurns(history.turns);
    } catch (error) {
      assertActive();
      throw new UnreadableHistoryError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    const threadId = record.sourceThreadId;
    // Connector history covers the main thread only. Never cache it as a complete archive.
    const material = await this.deps.materials.live({ sessionId: record.sessionId, threadId, runtimeId,
      sourceUpdatedAt: record.sourceUpdatedAt }, [{ id: threadId, runtimeId, name: 'main', path: 'main', turns,
      coverageNote: `来源：Host 主会话 · runtimeId=${runtimeId} · threadId=${threadId} · offset=0（从首条消息开始）` }],
      false, signal, async () => {
        assertActive();
        if (!await this.source(record)) throw new UnreadableHistoryError('Host 对话已变化');
      });
    assertActive();
    if (!await this.source(record)) throw new UnreadableHistoryError('Host 对话已变化');
    await this.publishMaterial(record, material);
  }

  private async begin(record: StoredMemory, signal: AbortSignal, assertActive: () => void) {
    const source = await this.source(record);
    if (!source && isHost(record)) throw new UnreadableHistoryError('Host 对话已变化');
    if (!source) { record.status = 'skipped'; await this.deps.repository.save(record); return; }
    if (isHost(record)) return this.collectHost(record, source.session, source.project.runtimeId!, signal, assertActive);
    const box = await this.client.getBox(record.sourceBoxId, signal);
    if (box.phase !== 'suspended' || box.operationId) return;
    const cached = await this.deps.materials?.cached({ sessionId: record.sessionId, threadId: record.sourceThreadId,
      sourceUpdatedAt: record.sourceUpdatedAt, boxId: record.sourceBoxId });
    if (cached) {
      assertActive();
      if (!await this.source(record)) { record.status = 'skipped'; await this.deps.repository.save(record); return; }
      await this.publishMaterial(record, cached); return;
    }
    const home = source.session.agentKind === 'claude-code' ? CLAUDE_MATERIAL_HOME : '/home/agent/workspace/.cocell/codex';
    const mount = (sandboxMounts(box) ?? []).filter(m => home === m.mountPath || home.startsWith(m.mountPath.replace(/\/$/, '') + '/'))
      .sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
    if (!mount) throw new Error('对话目录没有独立持久卷');
    record.volumeId = mount.volumeId;
    record.volumePath = posix.relative(mount.mountPath, home) || '.';
    record.status = 'exporting';
    record.exportRequestedAt = new Date().toISOString();
    assertActive();
    await this.deps.repository.save(record);
    try {
      const operation = await this.client.createVolumeExport(record.volumeId, record.volumePath, signal);
      record.exportOperationId = operation.id;
    } catch (error) {
      // A definite rejection is safe to defer; an unknown submission outcome is not.
      if (!(error instanceof CellboxError) || error.code !== 'BUSY') throw error;
      record.status = 'queued';
      delete record.exportRequestedAt;
    }
    assertActive();
    await this.deps.repository.save(record);
  }

  private async finish(record: StoredMemory, signal: AbortSignal, assertActive: () => void) {
    if (!record.exportOperationId || !record.volumeId) throw new Error('导出提交结果未确认，请重试；未确认的临时导出会自动过期');
    const operation = await this.client.getOperation(record.exportOperationId, signal);
    if (operation.kind !== 'volume-export' || operation.targetId !== record.volumeId) throw new Error('导出操作与源卷不匹配');
    if (operation.status === 'running' || operation.status === 'queued') return;
    if (operation.status === 'failed') throw new Error(operation.error?.message ?? '导出失败');
    if (!operation.result?.exportId) throw new Error('导出成功但缺少结果');
    record.exportId = operation.result.exportId;
    record.status = 'cleaning';
    assertActive();
    await this.deps.repository.save(record);
    const source = await this.source(record);
    if (!source) { record.status = 'skipped'; await this.deps.repository.save(record); return; }
    const directory = this.directory(record);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.removeWork(record, assertActive);
    assertActive();
    const work = await mkdtemp(join(directory, 'work-'));
    try {
      const archive = join(work, 'export.tar.gz');
      const info = await this.client.getVolumeExport(record.volumeId, record.exportId, signal);
      if (info.sizeBytes > 18 * 1024 ** 3) throw new Error('对话导出超过 18 GiB 限制');
      await this.client.downloadVolumeExport(record.volumeId, record.exportId, archive, info, signal);
      if (this.deps.materials) {
        const material = await this.deps.materials.archive({ sessionId: record.sessionId, threadId: record.sourceThreadId,
          sourceUpdatedAt: record.sourceUpdatedAt, boxId: record.sourceBoxId }, archive, signal,
        async () => { if (!await this.source(record)) throw new HttpError(409, '对话已变化，未发布旧版本材料'); }, source.session.agentKind);
        assertActive();
        if (!await this.source(record)) { record.status = 'skipped'; await this.deps.repository.save(record); return; }
        await this.publishMaterial(record, material);
        return;
      }
      const prepare = source.session.agentKind === 'claude-code' ? prepareClaudeArchive : this.deps.prepare ?? prepareMaterials;
      const prepared = await prepare(archive, join(work, 'files'), record.sourceThreadId, signal);
      assertActive();
      if (!await this.source(record)) { record.status = 'skipped'; await this.deps.repository.save(record); return; }
      // Each attempt publishes immutable files. Only the winning DB update makes its directory visible.
      const artifactId = randomUUID();
      await mkdir(join(directory, 'artifacts'), { recursive: true, mode: 0o700 });
      assertActive();
      await rename(join(work, 'files'), join(directory, 'artifacts', artifactId));
      record.artifactId = artifactId;
      record.files = prepared.files.map(file => ({ ...file, id: randomUUID() }));
      record.firstMessage = Array.from(prepared.firstMessage).slice(0, 1000).join('');
      record.fileCount = record.files.length;
      record.encryptedCount = prepared.encryptedCount;
      record.cleanedAt = new Date().toISOString();
      record.status = 'ready';
      delete record.error;
      assertActive();
      await this.deps.repository.save(record);
    } finally { await rm(work, { recursive: true, force: true }).catch(error => this.log('memory.local_cleanup_failed', error, record.id)); }
  }

  private async cleanup(record: StoredMemory, signal: AbortSignal, lease?: SharedLease) {
    try {
      if (!record.exportId && record.exportOperationId) {
        const operation = await this.client.getOperation(record.exportOperationId, signal);
        if (operation.kind !== 'volume-export' || operation.targetId !== record.volumeId) throw new Error('导出清理操作与源卷不匹配');
        if (operation.status === 'running' || operation.status === 'queued') return;
        record.exportId = operation.result?.exportId;
      }
      if (record.exportId && record.volumeId) await this.client.deleteVolumeExport(record.volumeId, record.exportId, signal);
    } catch (error) {
      if (!notFound(error)) { signal.throwIfAborted(); this.log('memory.export_cleanup_failed', error, record.id); return; }
    }
    signal.throwIfAborted(); lease?.assertHeld();
    await this.removeWork(record, () => { signal.throwIfAborted(); lease?.assertHeld(); });
    signal.throwIfAborted(); lease?.assertHeld();
    delete record.exportOperationId; delete record.exportId; delete record.exportRequestedAt;
    await this.deps.repository.save(record);
  }

  private async removeWork(record: StoredMemory, assertActive: () => void) {
    const directory = this.directory(record);
    const entries = await readdir(directory).catch(error => { if (missing(error)) return []; throw error; });
    for (const entry of entries.filter(name => /^work-[a-zA-Z0-9]+$/.test(name))) {
      assertActive();
      await rm(join(directory, entry), { recursive: true, force: true });
    }
  }

  private directory(record: StoredMemory) { return join(this.deps.directory, record.id); }
  private async publishMaterial(record: StoredMemory, material: ConversationMaterials) {
    record.artifactId = material.id;
    record.files = material.files.map(file => ({ ...file, id: randomUUID(), materialId: material.id }));
    record.firstMessage = material.firstMessage;
    record.fileCount = record.files.length;
    record.encryptedCount = material.encryptedCount;
    record.cleanedAt = new Date().toISOString();
    record.status = 'ready';
    delete record.error;
    await this.deps.repository.save(record);
  }
  private async requireRecord(id: string) {
    const record = await this.deps.repository.get(id);
    if (!record) throw new HttpError(404, '记忆材料不存在');
    return record;
  }
  private log(event: string, error: unknown, recordId?: string) {
    this.deps.logger?.write({ event, recordId, error: redactCredentials(error instanceof Error ? error.message : String(error)) });
  }
  async close() {
    this.controller.abort();
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }
}

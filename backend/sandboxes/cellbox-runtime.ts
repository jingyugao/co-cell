import { usesCentralRuntime, verifyExecution } from './central-runtime.js';
import { guestNode } from '../shared-files/agent-runtime.js';
import { requireHarnessRelease, selectHarness } from '../shared-files/harness.js';
import { traced } from '@co-cell/sandbox';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { SandboxLifecycle, type SandboxExtension, type SandboxHandle, type SandboxLifecycleContext } from '@co-cell/sandbox';
import { CellboxError, CellboxSandboxProvider, type CellboxArchive } from '../../packages/sandbox/src/providers/cellbox/index.js';
import { HttpError } from '../../util/errors.js';
import type { SandboxInfo } from '../../packages/sandbox/src/types.js';
import { CodexAppServerClient } from '../../packages/agentcore/src/index.mjs';
import type { AppServerEndpoint } from '../execution/container-runtime.js';
import type { RemoteArchives } from '../archives/remote.js';
import type { RemoteArchiveMetadata, RemoteArchiveRef } from '../../protocol/remote-archive-types.js';
import { downloadOssArchive } from '../archives/oss-download.js';
import { createCellboxVolumeBackups } from './cellbox-volume-backups.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import type { WorkspaceTarget } from './types.js';
import { SandboxRuntimeConfig, type SandboxRuntimeConfigOptions } from './runtime-config.js';
import type { RuntimeLog } from '../infra/diagnostics/runtime-log.js';
import { readClaudeModelSettings, type ClaudeModelSettings } from '../../deploy/box-wrap/acp/model-settings.mjs';
const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const node = '/usr/local/bin/node';
const workspace = '/home/agent/workspace';
export const CELLBOX_PRODUCT_PATHS = { root: `${workspace}/.cocell`, node };
const metadata = (a: CellboxArchive): RemoteArchiveMetadata => ({ id: a.id, createdAt: a.createdAt, sizeBytes: a.size, sha256: a.sha256, imageId: a.imageId, sourceSandboxId: a.sourceBoxId, ...(a.portable ? { portable: true } : {}) });
export interface CellboxRuntimeIntegrationOptions extends SandboxRuntimeConfigOptions {
    profileId: string;
    lifecycle?: SandboxLifecycle;
    extensions?: readonly SandboxExtension[];
    logger?: RuntimeLog;
}
/** Product initialization. Cellbox retains ownership of identities, forwarding and archive bytes. */
export class CellboxRuntimeIntegration {
    readonly lifecycle: SandboxLifecycle;
    readonly remoteArchives: RemoteArchives;
    private readonly runtimeConfig: SandboxRuntimeConfig;
    private readonly prepared = new Map<string, { generation: number; workspace: string }>();
    constructor(private readonly options: CellboxRuntimeIntegrationOptions) {
        const runtimeConfig = new SandboxRuntimeConfig(options);
        this.runtimeConfig = runtimeConfig;
        this.lifecycle = options.lifecycle ?? new SandboxLifecycle([...(options.extensions ?? []), runtimeConfig.extension, {
            name: 'product-resource-cache', post: async context => {
                if (context.action !== 'destroy' || !context.sandboxId) return;
                this.prepared.delete(context.sandboxId);
            },
        }]);
        const ossArchiveEndpoint = process.env.OSS_ENDPOINT;
        const volumes = createCellboxVolumeBackups(options.provider, options.profileId, this.lifecycle);
        this.remoteArchives = {
            policy: volumes.policy,
            list: volumes.list,
            verifyFailedCreation: volumes.verifyFailedCreation,
            capture: volumes.capture,
            removeVolume: volumes.removeVolume,
            inspect: async (ref) => {
                if (ref.storageType === 'cellbox-volume') return volumes.inspect(ref);
                if (ref.storageType === 'oss') return { id: ref.id, createdAt: ref.createdAt, sizeBytes: ref.sizeBytes, sha256: ref.sha256, imageId: ref.imageId, sourceSandboxId: ref.sourceSandboxId, storageType: 'oss', metadata: ref.metadata };
                return metadata(await options.provider.client.getArchive(ref.id));
            },
            restore: async (target, ref, key, onCandidate, observation) => {
                if (ref.storageType === 'cellbox-volume') return volumes.restore(target, ref, key, onCandidate, observation);
                if (target.imageSelection && !target.imageSelection.revisionId) throw new HttpError(409, '旧导入镜像尚未迁移为 Cellbox revision。');
                const context: SandboxLifecycleContext = { action: 'restore', resourceKey: `project:${target.projectId ?? target.id}` };
                return this.lifecycle.run(context, async () => {
                    if (ref.storageType === 'oss') {
                        if (target.imageSelection) throw new Error('Imported images cannot restore protected OSS archives');
                        if (!ossArchiveEndpoint) throw new Error('OSS restore endpoint is unavailable');
                        const createContext: SandboxLifecycleContext = { action: 'create', resourceKey: context.resourceKey, metadata: { deferAgentInstall: 'true' } };
                        let candidate!: SandboxState;
                        await this.lifecycle.run(createContext, async () => {
                            const handle = await options.provider.create(options.profileId, { timeoutMs: 120_000, lifecycle: { onTimeout: 'pause', autoResume: false }, metadata: { projectId: target.projectId ?? target.id, cellboxOwnerKey: `project:${target.projectId ?? target.id}:oss-restore:${key}`, cellboxStaged: 'true' } });
                            candidate = { id: handle.sandboxId, template: options.profileId, status: 'starting', workingDirectory: workspace };
                            await onCandidate(candidate);
                            createContext.sandboxId = context.sandboxId = candidate.id;
                            createContext.sandbox = handle;
                        });
                        await this.timed('archive.restore_oss', candidate.id, async () => {
                            await runtimeConfig.ensureArchiveCredentials(candidate.id);
                            const result = await options.provider.client.runTool(candidate.id, 'cocell_archive_restore', [JSON.stringify(ref.metadata), ossArchiveEndpoint], 5 * 60_000);
                            if (result.exitCode !== 0) throw new Error(result.stderr || `OSS archive restore exited ${result.exitCode}`);
                        });
                        const box = await options.provider.client.getBox(candidate.id);
                        candidate.mounts = box.mounts;
                        candidate.homeVolumeId = box.homeVolumeId;
                        candidate.ownerKey = box.ownerKey;
                        candidate.image = { reference: box.image, id: box.imageId ?? box.image, repoDigests: [] };
                        return candidate;
                    }
                    const op = await options.provider.client.restoreBox({ ...options.provider.defaultSelector, ownerKey: `project:${target.projectId ?? target.id}:restore:${key}`, archiveId: ref.id, ...(target.imageSelection?.revisionId ? { revisionId: target.imageSelection.revisionId, templateId: undefined } : {}), ...(ref.portable ? { acceptImageChange: true } : {}) });
                    const candidate: SandboxState = { id: op.targetId, template: options.profileId, status: 'starting', workingDirectory: target.settings.workingDirectory };
                    await onCandidate(candidate);
                    context.sandboxId = candidate.id;
                    await this.timed('cellbox.restore_operation', candidate.id, () => options.provider.waitForOperation(op));
                    const box = await options.provider.client.getBox(candidate.id);
                    candidate.mounts = box.mounts;
                    candidate.homeVolumeId = box.homeVolumeId;
                    candidate.ownerKey = box.ownerKey;
                    if (box.phase !== 'staged')
                        throw new Error('Cellbox did not return a staged restore candidate');
                    candidate.image = { reference: box.image, id: box.imageId ?? box.image, repoDigests: [] };
                    return candidate;
                });
            },
            activate: async (candidate) => {
                const resourceKey = candidate.ownerKey && usesCentralRuntime(options, candidate.id, candidate.ownerKey)
                    ? candidate.ownerKey : `sandbox:${candidate.id}`;
                await this.lifecycle.run({ action: 'activate', resourceKey, sandboxId: candidate.id }, async () => {
                    const handle = await options.provider.connectForSetup(candidate.id);
                    await this.prepare(handle, { id: candidate.id, settings: { workingDirectory: candidate.workingDirectory }, sandbox: candidate, updatedAt: new Date().toISOString() }, AbortSignal.timeout(120000));
                    const box = await options.provider.client.getBox(candidate.id);
                    if (box.phase === 'staged') await this.timed('cellbox.activate', candidate.id,
                        () => options.provider.activateBox(candidate.id, `cocell-activate-${candidate.id}`));
                    else if (box.phase !== 'running') throw new Error(`Cellbox restore candidate is ${box.phase}`);
                });
            },
            download: async (ref, destination) => {
                if (ref.storageType === 'cellbox-volume') throw new HttpError(422, 'Cellbox 磁盘备份暂不支持文件浏览');
                if (ref.sizeBytes > 256 * 1024 * 1024)
                    throw new Error('Archive exceeds the 256 MiB interactive browsing limit');
                if (ref.storageType === 'oss') return downloadOssArchive(ref, destination);
                const bytes = await options.provider.client.downloadArchive(ref.id, 256 * 1024 * 1024);
                if (bytes.byteLength !== ref.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== ref.sha256)
                    throw new Error('Cellbox archive integrity check failed');
                await writeFile(destination, bytes, { mode: 0o600, flag: 'wx' });
            },
        };
    }
    async prepare(handle: SandboxHandle, target: WorkspaceTarget, signal: AbortSignal, observation?: SandboxInfo): Promise<boolean> {
        return this.timed('product.prepare', handle.sandboxId, async () => {
            const box = observation ? undefined : await this.options.provider.client.getBox(handle.sandboxId, signal);
            const phase = observation?.metadata?.phase ?? box?.phase;
            const generation = observation ? Number(observation.metadata?.generation) : box?.generation;
            if ((observation && observation.sandboxId !== handle.sandboxId) || (phase !== 'running' && phase !== 'staged')
                || !Number.isSafeInteger(generation) || generation! < 1)
                throw new Error(`Cellbox snapshot does not describe a prepared running Box ${handle.sandboxId}`);
            const capabilities = observation?.capabilities ?? box?.capabilities;
            if (capabilities?.mountedGuest !== true || capabilities.mountedWorkloadSetup !== true ||
                capabilities.mountedReleaseTools !== true || capabilities.mountedDebugHome !== true)
                throw new HttpError(409, 'Sandbox 需要使用挂载式 Guest、Harness 和工具凭据 (mountedReleaseTools required, exact image trust alone is unsupported)');
            const directory = target.settings.workingDirectory;
            const cached = this.prepared.get(handle.sandboxId);
            const fresh = !cached || cached.generation !== generation || cached.workspace !== directory;
            if (fresh) {
                await this.prepareWorkspace(handle, directory, signal);
                if (phase === 'running') this.prepared.set(handle.sandboxId, { generation: generation!, workspace: directory });
            }
            return fresh;
        }, false);
    }
    private async prepareWorkspace(handle: SandboxHandle, directory: string, signal: AbortSignal) {
        if (posix.normalize(directory) !== directory || (directory !== workspace && !directory.startsWith(workspace + '/')))
            throw new Error(`Cellbox project workspace must be inside ${workspace}`);
        signal.throwIfAborted();
        // The mounted Harness prepares the standard directories on boot.
        if (directory === workspace) return;
        const script = `const fs=require('node:fs'),path=require('node:path');let p=${JSON.stringify(workspace)};for(const part of ${JSON.stringify(directory.slice(workspace.length + 1).split('/'))}){p=path.join(p,part);try{fs.mkdirSync(p,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid())throw Error('Unsafe project directory');}`;
        const result = await handle.commands.run(`${guestNode(handle.sandboxId, node)} -e ${q(script)}`, { user: 'agent', signal, timeoutMs: 30000 });
        if (result.exitCode !== 0) throw new Error('无法准备 Sandbox 项目目录：' + result.stderr.slice(-400));
    }
    /** Reconcile active instances after operator configuration changes; never wake paused boxes. */
    async reconcile(target: WorkspaceTarget): Promise<void> {
        if (!target.sandbox) return;
        const box = await this.options.provider.client.getBox(target.sandbox.id);
        if (box.phase !== 'running' && box.phase !== 'staged') return;
        await this.lifecycle.run({ action: 'reconcile', resourceKey: `project:${target.projectId ?? target.id}`,
            sandboxId: target.sandbox.id }, async () => {});
    }
    async appServer(boxId: string): Promise<AppServerEndpoint> {
        if (this.options.isCentralBox?.(boxId)) throw new HttpError(409, '集中模式不在 Sandbox 内运行 App Server');
        const endpoint = await this.options.connector?.appServer(boxId);
        if (endpoint) return endpoint;
        const access = await this.options.provider.getServiceAccess(boxId, 4500);
        const url = new URL(access.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        return { url: url.href, headers: access.headers };
    }
    async readClaudeDefaults(boxId: string, signal: AbortSignal): Promise<ClaudeModelSettings> {
        if (this.options.isCentralBox?.(boxId) || await this.options.connector?.binding(boxId)) throw new HttpError(409, '当前 Box Connector 的 ACP 宿主未提供模型设置接口');
        const handle = await this.options.provider.connect(boxId, { signal });
        // Older ACP releases set this same explicit CLAUDE_CONFIG_DIR and lack the defaults endpoint.
        const path = `${CELLBOX_PRODUCT_PATHS.root}/claude`;
        const script = `(${readClaudeModelSettings.toString()})(${JSON.stringify(path)}).then(result => console.log(JSON.stringify(result)))`;
        const result = await handle.commands.run(`${guestNode(boxId, node)} -e ${q(script)}`, { user: 'agent', signal, timeoutMs: 2500 });
        if (result.exitCode !== 0) throw new HttpError(502, '无法读取 Sandbox 的 Claude 默认模型');
        return JSON.parse(result.stdout) as ClaudeModelSettings;
    }
    private async timed<T>(phase: string, sandboxId: string, action: () => Promise<T>, recordSpan = true): Promise<T> {
        const startedAt = new Date().toISOString();
        const started = performance.now();
        let status = 'succeeded';
        try { return await (recordSpan ? traced(phase, { 'sandbox.id': sandboxId }, action) : action()); }
        catch (error) { status = 'failed'; throw error; }
        finally {
            void this.options.logger?.write({ event: 'sandbox.runtime_stage', phase, sandboxId, status,
                startedAt, finishedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started) });
        }
    }
    async verify(boxId: string) { return this.timed('product.verify', boxId, async () => {
      if (this.options.centralRuntime && usesCentralRuntime(this.options, boxId, (await this.options.provider.client.getBox(boxId)).ownerKey))
        return verifyExecution(this.options.provider, boxId);
      const endpoint = await this.appServer(boxId); let client: CodexAppServerClient | undefined; try {
        client = await CodexAppServerClient.spawn({ ...endpoint, requestTimeoutMs: 10000 });
    }
    finally {
        await client?.close();
    } }); }
    async upgradeHarness(boxId: string, requested?: string) {
        const { agentRuntime, provider, sharedDataRoot } = this.options;
        const box = await provider.client.getBox(boxId);
        if (!sharedDataRoot || !box.capabilities.workloadReleases) throw new HttpError(422, '此 Box 未配置挂载的 Harness');
        if (box.phase !== 'running') throw new HttpError(409, 'Sandbox 未运行');
        if (usesCentralRuntime(this.options, boxId, box.ownerKey)) {
            const projectId = /^project:([^:]+)/.exec(box.ownerKey ?? '')?.[1];
            if (!projectId) throw new HttpError(409, '无法确认执行环境所属项目');
            return this.runtimeConfig.refreshExecution(boxId, projectId, requested);
        }
        const selection = await agentRuntime?.upgradeSelection(boxId, requested);
        requested = selection?.revision ?? requested ?? box.harnessRevision;
        if (box.harnessRevision && requested !== box.harnessRevision) throw new HttpError(409, '镜像模板已固定其他 Harness');
        if (selection?.modelRuntime) requested = await requireHarnessRelease(sharedDataRoot, requested, true);
        const revision = await selectHarness(sharedDataRoot, boxId, requested, false, selection?.verify);
        await provider.client.updateWorkload(boxId, revision);
        return revision;
    }
    async close() {
        this.prepared.clear();
    }
}

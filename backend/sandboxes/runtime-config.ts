import { selectExecution, usesCentralRuntime, verifyExecution, type CentralPolicy } from './central-runtime.js';
import type { AgentRuntime } from '../shared-files/agent-runtime.js';
import { selectHarness } from '../shared-files/harness.js';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SandboxExtension, SandboxLifecycleContext } from '@co-cell/sandbox';
import type { CellboxBox, CellboxSandboxProvider } from '../../packages/sandbox/src/providers/cellbox/index.js';
import type { SecretService } from '../secrets/service.js';
import type { ToolHomeRuntimeConfig } from '../../protocol/secret-types.js';
import type { RuntimeLog } from '../infra/diagnostics/runtime-log.js';
import { HttpError } from '../../util/errors.js';
import type { BoxConnectorRuntime } from '../host-runtimes/box-runtime.js';
import type { SharedCoordinator } from '../infra/storage/coordination.js';

export interface SandboxRuntimeConfigOptions extends CentralPolicy {
  preserveOnConnect?: (boxId: string) => boolean;
  agentRuntime?: AgentRuntime;
  provider: CellboxSandboxProvider;
  credentialSlots?: Record<string, string>;
  secrets?: SecretService;
  toolBrokerUrl?: string;
  connector?: BoxConnectorRuntime;
  connectorCoordinator?: Pick<SharedCoordinator, 'run'>;
  logger?: RuntimeLog;
  /** CoCell's writable view of the same directory mounted read-only by the Box. */
  sharedDataRoot?: string;
}

function assertActive(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Lifecycle operation aborted', 'AbortError');
}

function awaitActive<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  assertActive(signal);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(signal.reason ?? new DOMException('Lifecycle operation aborted', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
  });
}

type SyncMode = 'normal' | 'archive' | 'refresh';

/** Distributes protected configuration only at lifecycle boundaries. */
export class SandboxRuntimeConfig {
  private readonly pending = new Map<string, Promise<void>>();
  readonly extension: SandboxExtension = {
    name: 'runtime-config',
    pre: async context => {
      if (context.action !== 'activate') return;
      await this.sync(context);
      if (context.sandboxId && !this.central(context)) await this.options.agentRuntime?.requireInstalled(context.sandboxId);
    },
    post: async context => {
      // A file download or preview must not replace a completed project's workload.
      if (context.action === 'connect' && context.sandboxId && this.options.preserveOnConnect?.(context.sandboxId)) return;
      if (['create', 'connect', 'restore', 'reconcile'].includes(context.action)) await this.sync(context);
      if (context.action === 'resume' && context.sandboxId && (this.central(context) || await this.options.connector?.binding(context.sandboxId)))
        await this.sync(context);
      if (this.central(context) && context.sandboxId && ['create', 'restore'].includes(context.action)) {
        if (context.action === 'create' && context.metadata?.deferAgentInstall !== 'true') {
          const id = context.sandboxId;
          const box = await this.options.provider.client.getBox(id, context.signal);
          if (box.phase === 'staged') {
            await this.options.provider.activateBox(id, `cocell-activate-${id}`);
            await verifyExecution(this.options.provider, id);
          }
        }
        return;
      }
      if (this.options.agentRuntime && context.sandboxId && context.metadata?.deferAgentInstall !== 'true'
          && (context.action === 'create' || context.action === 'restore')) {
        const id = context.sandboxId;
        const projectId = context.metadata?.projectId ?? (context.resourceKey.startsWith('project:')
          ? context.resourceKey.slice('project:'.length) : (await this.options.secrets?.repository.runtime(id))?.projectId);
        if (!projectId) throw new Error('Project identity is required to install the Agent');
        const signal = context.signal ?? AbortSignal.timeout(60_000);
        const box = await this.options.provider.client.getBox(id, signal);
        if (box.phase === 'running') {
          await this.options.agentRuntime.requireInstalled(id, projectId);
          return;
        }
        if (box.phase !== 'staged') throw new Error('Sandbox is unavailable for Agent installation');
        const handle = context.sandbox ?? await this.options.provider.connectForSetup(id);
        // Read only this Box's immutable selector. Never fall back to PATH or current.
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid Box ID');
        const check = `root=/var/lib/cellbox/shared/harness; rev=$(cat "$root/boxes/${id}") || exit 1; `
          + 'case "$rev" in *[!0-9a-f]*) exit 1;; esac; [ "${#rev}" = 64 ] && "$root/versions/$rev/bin/node" --version';
        const result = await handle.commands.run(check, { user: 'agent', timeoutMs: 5000, signal });
        if (result.exitCode !== 0) throw new Error('所选引擎层未提供可执行的 Node.js');
        await this.options.agentRuntime.install(handle, projectId, signal);
        signal.throwIfAborted();
        if (context.action === 'create')
          await this.options.provider.activateBox(id, `cocell-activate-${id}`);
      }
      if (context.action === 'destroy' && context.sandboxId) {
        const boxId = context.sandboxId;
        assertActive(context.signal);
        await this.withConnectorLock(boxId, async () => {
          await this.options.connector?.revoke(boxId);
          if (this.options.sharedDataRoot) {
            const paths = [this.sourcePath(boxId), join(this.options.sharedDataRoot, 'harness', 'boxes', boxId)];
            if (this.options.connector) paths.push(this.connectorMarker(boxId));
            for (const path of paths) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
          }
        });
        await this.options.agentRuntime?.forget(boxId);
        await this.options.secrets?.repository.forgetRuntime(boxId);
        assertActive(context.signal);
      }
    },
  };
  constructor(private readonly options: SandboxRuntimeConfigOptions) {}

  /** OSS credentials are only needed at archive boundaries, never at startup. */
  ensureArchiveCredentials(boxId: string) {
    return this.sync({ action: 'connect', resourceKey: `sandbox:${boxId}`, sandboxId: boxId }, 'archive');
  }

  async refreshExecution(boxId: string, projectId: string, requested?: string) {
    const revision = process.env.COCELL_EXEC_RELEASE;
    if (!revision || requested && requested !== revision)
      throw new HttpError(409, '集中模式只允许使用指定的执行服务版本');
    const context = { action: 'reconcile', resourceKey: 'project:' + projectId, sandboxId: boxId } as const;
    if (!this.central(context)) throw new HttpError(409, '项目未启用集中运行时');
    await this.sync(context, 'refresh');
    return revision;
  }

  private central(context: Readonly<SandboxLifecycleContext>) {
    return usesCentralRuntime(this.options, context.sandboxId ?? '',
      context.metadata?.projectId ? 'project:' + context.metadata.projectId : context.resourceKey);
  }

  private async sync(context: Readonly<SandboxLifecycleContext>, mode: SyncMode = 'normal') {
    const boxId = context.sandboxId;
    if (!boxId) throw new Error('Sandbox identity is required for runtime configuration');
    assertActive(context.signal);
    const previous = this.pending.get(boxId) ?? Promise.resolve();
    const startedAt = new Date().toISOString(), started = performance.now();
    const current = previous.catch(() => {}).then(() =>
      this.withConnectorLock(boxId, () => this.apply(boxId, context, mode)));
    this.pending.set(boxId, current);
    // Keep the serialized queue attached to current even if this caller stops
    // waiting. A later lifecycle action must not overtake an in-flight write.
    void current.finally(() => { if (this.pending.get(boxId) === current) this.pending.delete(boxId); }).catch(() => {});
    let status = 'succeeded';
    try { await awaitActive(current, context.signal); } catch (error) { status = 'failed'; throw error; }
    finally {
      void this.options.logger?.write({ event: 'sandbox.runtime_stage', phase: mode === 'archive' ? 'archive.credentials' : 'runtime.credentials', sandboxId: boxId,
        status, startedAt, finishedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started) });
    }
  }

  private withConnectorLock<T>(boxId: string, action: () => Promise<T>) {
    // Issuance and publication must stay ordered across API replicas as well
    // as within the local queue, or an old generation could overwrite the slot source.
    return this.options.connectorCoordinator?.run(`cellbox-connector:${boxId}`, action) ?? action();
  }

  private async apply(boxId: string, context: Readonly<SandboxLifecycleContext>, mode: SyncMode) {
    const archive = mode === 'archive';
    const signal = context.signal;
    assertActive(signal);
    const box = await this.options.provider.client.getBox(boxId, signal);
    assertActive(signal);
    const { connector, sharedDataRoot } = this.options;
    const projectId = context.metadata?.projectId ?? /^project:([^:]+)/.exec(context.resourceKey)?.[1];
    if (!archive && this.central(context)) {
      if (mode === 'refresh' && box.phase !== 'running') throw new HttpError(409, 'Sandbox 未运行');
      // OSS import uses the protected restore helper before the outer restore
      // selects exec-server. The staged helper release is never activated.
      if (context.action === 'create' && context.metadata?.deferAgentInstall === 'true') {
        if (box.phase !== 'staged' || !sharedDataRoot || !box.capabilities.workloadReleases)
          throw new Error('OSS restore requires a staged Box with mounted releases');
        await selectHarness(sharedDataRoot, boxId, process.env.COCELL_ENGINE_RELEASE, false,
          revision => access(join(sharedDataRoot, 'harness', 'versions', revision, 'protected/cocell-archive-restore')));
        return;
      }
      const preserve = mode !== 'refresh' && ['connect', 'resume', 'reconcile'].includes(context.action);
      await selectExecution(this.options.provider, sharedDataRoot, box, async () => {
        if (!box.capabilities.protectedTools || !this.options.secrets)
          throw new Error('Central tools require protected tool credentials');
        const owner = /^project:([^:]+)/.exec(box.ownerKey ?? '')?.[1];
        if (owner && projectId && owner !== projectId) throw new HttpError(409, '执行环境所属项目不匹配');
        await this.credentials(box, context, false, projectId ?? owner);
      }, preserve, signal);
      if (box.phase === 'running' && context.action !== 'resume') await verifyExecution(this.options.provider, boxId);
      return;
    }
    const binding = archive ? undefined : await connector?.binding(boxId);
    const enableConnector = !archive && connector?.enablesNewBox(projectId) && !binding
      && box.phase === 'staged' && ['create', 'restore'].includes(context.action);
    let selectedRevision: string | undefined;
    if (this.options.sharedDataRoot && box.capabilities.workloadReleases
        && (context.action === 'create' || box.phase === 'staged' && ['activate', 'restore'].includes(context.action))) {
      const revision = projectId && this.options.agentRuntime
        ? await this.options.agentRuntime.selectForBox(this.options.sharedDataRoot, boxId, projectId, box.harnessRevision)
        : await selectHarness(this.options.sharedDataRoot, boxId, box.harnessRevision, true);
      selectedRevision = revision;
      // Ordinary creates are already running; staged restores start their selected release on activate.
      if (box.phase === 'running') await this.options.provider.client.updateWorkload(boxId, revision, signal);
    }
    if ((enableConnector || binding) && (!box.capabilities.protectedTools || !box.capabilities.workloadReleases || !sharedDataRoot || !this.options.secrets))
      throw new Error('Box Connector requires a mounted Harness and protected tool credentials');
    if (enableConnector) {
      if (!selectedRevision) throw new Error('Box Connector requires a selected Harness');
      await access(join(sharedDataRoot!, 'harness', 'versions', selectedRevision, 'product/cocell/cellbox-connector.mjs'));
    }
    if (!box.capabilities.protectedTools) return;
    await this.credentials(box, context, archive, projectId ?? binding?.projectId, Boolean(enableConnector || binding));
  }

  private async credentials(box: CellboxBox, context: Readonly<SandboxLifecycleContext>, archive: boolean,
    projectId?: string, provisionConnector = false) {
    const { sharedDataRoot, connector } = this.options;
    const boxId = context.sandboxId!;
    const signal = context.signal;
    if (box.phase !== 'running' && box.phase !== 'staged') throw new Error(`Cannot configure Cellbox in phase ${box.phase}`);
    const generation = box.generation;
    // Cold rebuild loses guest credential slots even though HOME and the stable
    // provisioning revision survive. A digest is not proof the slot still exists.
    const restoreRuntimeConfig = context.metadata?.restoreRuntimeConfig === 'true';
    const repository = this.options.secrets?.repository;
    const previous = await repository?.runtime(boxId);
    assertActive(signal);
    // The provisioning revision survives execution changes; Cellbox's live generation fences writes.
    const revision = previous?.generation ?? generation;
    const home = !archive && this.options.secrets;
    if (home && !box.capabilities.mountedDebugHome)
      throw new Error('Mounted HOME credentials are required; rebuild the Sandbox with a current Cellbox image');
    let slots: Record<string, Uint8Array>;
    let applied: Record<string, string>;
    if (this.options.secrets) {
      applied = await repository!.runtimeConfig(boxId, revision);
      assertActive(signal);
      slots = {};
      if (archive) {
        slots = {
          cocell_oss_access_key: Buffer.from(process.env.OSS_ACCESS_KEY || '\n'),
          cocell_oss_secret_key: Buffer.from(process.env.OSS_SECRET_KEY || '\n'),
        };
      } else {
        const credentialProjectId = projectId ?? previous?.projectId;
        if (!credentialProjectId) throw new Error('Project identity is required for tool credentials');
        if (!this.options.toolBrokerUrl) throw new Error('COCELL_TOOL_BROKER_URL is required');
        if (!previous || previous.projectId !== credentialProjectId) {
          assertActive(signal);
          await this.options.secrets.registerRuntime(boxId, credentialProjectId, revision);
          assertActive(signal);
        }
        const catalogToken = this.options.secrets.runtimeCatalogToken(boxId);
        const config: ToolHomeRuntimeConfig = { mode: 'home', boxId, url: this.options.toolBrokerUrl, catalogToken };
        // Central shells use only the broker. They never install native credentials into the agent HOME.
        if (sharedDataRoot && !this.central(context)) {
          // Older Boxes never opt in during a reconcile. Retain eligibility for
          // an enrolled Box across retries and cold recovery.
          const creating = box.phase === 'staged' && ['create', 'restore'].includes(context.action);
          const enrolled = creating || await this.hasBootstrapIdentity(boxId);
          if (enrolled) config.bootstrapToken = this.options.secrets.runtimeBootstrapToken(boxId,
            { projectId: credentialProjectId, generation: revision });
        }
        if (provisionConnector) config.connector = await connector!.provision({ boxId, projectId: credentialProjectId, boxGeneration: generation });
        slots = { cocell_tool_runtime: Buffer.from(JSON.stringify(config)) };
        // Publish durable source state even when the historical delivery digest
        // matches. The guest reloads this file after execution replacement.
        if (this.options.sharedDataRoot) await this.publishRuntimeSource(boxId, slots.cocell_tool_runtime);
        if (config.connector) {
          await mkdir(join(sharedDataRoot!, 'runtime', 'connectors'), { recursive: true, mode: 0o755 });
          await writeFile(this.connectorMarker(boxId), '', { flag: 'wx', mode: 0o644 }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
          });
        }
      }
    } else {
      slots = await this.archiveSlots(archive);
      assertActive(signal);
      applied = {};
    }
    const digests = Object.fromEntries(Object.entries(slots).map(([slot, bytes]) => [slot, createHash('sha256').update(bytes).digest('hex')]));
    const changed = Object.fromEntries(Object.entries(slots).filter(([slot]) => restoreRuntimeConfig || applied[slot] !== digests[slot]));
    if (!Object.keys(changed).length) return;
    const acknowledge = async () => {
      const acknowledged = digests;
      assertActive(signal);
      // A central OSS restore has no broker registration. The two temporary
      // archive slots may be republished safely on retry.
      if (repository && (!archive || previous)) await repository.markRuntimeConfigs(boxId, revision, acknowledged);
      assertActive(signal);
      Object.assign(applied, acknowledged);
    };
    if (box.capabilities.credentialBatch) {
      assertActive(signal);
      await this.options.provider.client.writeCredentials(boxId, generation, changed, signal);
      assertActive(signal);
      await acknowledge();
      return;
    }
    for (const [slot, bytes] of Object.entries(changed)) {
      const digest = digests[slot];
      assertActive(signal);
      await this.options.provider.client.writeCredential(boxId, slot, bytes, signal);
      assertActive(signal);
      // Do not acknowledge a write against a generation that changed mid-sync.
      if ((await this.options.provider.client.getBox(boxId, signal)).generation !== generation)
        throw new Error('Cellbox generation changed during runtime configuration');
      assertActive(signal);
      if (repository) {
        assertActive(signal);
        await repository.markRuntimeConfig(boxId, revision, slot, digest);
      }
      assertActive(signal);
      applied[slot] = digest;
    }
    await acknowledge();
  }

  private async archiveSlots(archive: boolean): Promise<Record<string, Uint8Array>> {
    const oss = new Set(['__ossAccessKey', '__ossSecretKey']);
    const mapping = Object.fromEntries(Object.entries(this.options.credentialSlots ?? {}).filter(([source]) => archive && oss.has(source)));
    if (!Object.keys(mapping).length) return {};
    const files: Record<string, Uint8Array> = {
      __ossAccessKey: Buffer.from(process.env.OSS_ACCESS_KEY ?? ''),
      __ossSecretKey: Buffer.from(process.env.OSS_SECRET_KEY ?? ''),
    };
    return Object.fromEntries(Object.entries(mapping).map(([source, slot]) => {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(slot)) throw new Error('Invalid Cellbox credential slot mapping');
      const value = files[source];
      return [slot, value?.byteLength ? value : Buffer.from('\n')];
    }));
  }

  private sourcePath(boxId: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(boxId)) throw new Error('Invalid Box identity');
    return join(this.options.sharedDataRoot!, 'runtime', 'tool-configs', `${boxId}.json`);
  }

  private async hasBootstrapIdentity(boxId: string) {
    const previous = await readFile(this.sourcePath(boxId), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous === undefined) return false;
    try { return Boolean((JSON.parse(previous) as ToolHomeRuntimeConfig | null)?.bootstrapToken); }
    catch (error) { if (error instanceof SyntaxError) return false; throw error; }
  }

  private connectorMarker(boxId: string) {
    // Reuse the same validated identity as the private credential source.
    this.sourcePath(boxId);
    return join(this.options.sharedDataRoot!, 'runtime', 'connectors', boxId);
  }

  private async publishRuntimeSource(boxId: string, bytes: Uint8Array) {
    const destination = this.sourcePath(boxId);
    const directory = join(this.options.sharedDataRoot!, 'runtime', 'tool-configs');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe tool configuration directory');
    await chmod(directory, 0o700);
    const temporary = join(directory, `.${boxId}-${randomUUID()}`);
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}

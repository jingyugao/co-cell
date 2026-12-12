import type { Project, ProjectSandboxOperation, BoxRef } from '../../protocol/types.js';
import type { SandboxState } from '../../protocol/sandbox-types.js';
import type { SandboxRuntime } from '../execution/container-runtime.js';
import { HttpError, SandboxNotConfiguredError } from '../../util/errors.js';
import { querySandbox } from '../sandboxes/status.js';
import type { ProjectResumeObserver } from '../../protocol/resume-types.js';
import type { ProjectImageSelection } from '../../protocol/image-types.js';
import type { ProjectService } from './service.js';

export type BoxAction = 'create' | 'checkpoint' | 'resume' | 'release';
export type BoxRequest = { requestId: string; expectedBoxRef: BoxRef | null };
export const boxRef = (box?: SandboxState): BoxRef | null => box ? { provider: 'cellbox', boxId: box.id } : null;

export function sameBox(a: BoxRef | null, b: BoxRef | null) {
  return a?.provider === b?.provider && a?.boxId === b?.boxId;
}

export function requestReceipt(project: Project, key: string) {
  return [project.sandboxOperation, ...project.sandboxRequests ?? []].find(op => op?.requestId === key);
}

export function previousRequest(project: Project, request: BoxRequest, action: ProjectSandboxOperation['kind']) {
  const prior = requestReceipt(project, request.requestId);
  if (prior && (prior.kind !== action || !sameBox(prior.expectedBoxRef ?? null, request.expectedBoxRef)))
    throw new HttpError(409, 'requestId 已用于不同的操作或 Sandbox 引用');
  return prior;
}

/** The read side is also available in Host-only installations. */
export class ProjectBoxes {
  constructor(private projects: ProjectService, private runtime?: SandboxRuntime,
    private adapter?: {
      save(id: string, sandbox: SandboxState, restore: boolean, image?: ProjectImageSelection, expectedId?: string | null): Promise<void>;
      run(id: string, action: BoxAction, request: BoxRequest | undefined, progress?: ProjectResumeObserver): Promise<void>;
    }) {}

  getBinding(projectId: string) {
    const ref = boxRef(this.projects.get(projectId).sandbox);
    return ref && { projectId, boxRef: ref };
  }

  getOperation(id: string, operationId: string): ProjectSandboxOperation | undefined {
    const project = this.projects.get(id);
    return [project.sandboxOperation, ...project.sandboxRequests ?? []].find(op => op?.id === operationId);
  }

  /** Submit under the existing project lock. A retry only reads the durable receipt. */
  async submit(id: string, requestId: string | undefined, action: BoxAction, expectedBoxRef: BoxRef | null, progress?: ProjectResumeObserver) {
    if (!this.adapter || !this.runtime) throw new SandboxNotConfiguredError();
    // Legacy callers omit a key. Their provider errors and rejoin of pending
    // creation intents retain the original synchronous HTTP semantics.
    if (requestId === undefined) {
      if (!sameBox(this.getBinding(id)?.boxRef ?? null, expectedBoxRef)) throw new HttpError(409, '项目 Sandbox 引用已变化');
      await this.adapter.run(id, action, undefined, progress);
      return this.projects.get(id).sandboxOperation!;
    }
    if (!/^[!-~]{1,128}$/.test(requestId)) throw new HttpError(400, '无效的 requestId');
    const request = { requestId, expectedBoxRef };
    const project = this.projects.get(id);
    const prior = previousRequest(project, request, action);
    if (prior) return prior;
    if (!sameBox(expectedBoxRef, boxRef(project.sandbox)) || (action === 'create') !== (expectedBoxRef === null))
      throw new HttpError(409, '项目 Sandbox 引用已变化');
    const capabilities = await this.getCapabilities(id);
    if (capabilities[action] !== 'supported') throw new HttpError(503, 'Sandbox 操作不受支持或状态未知');
    try {
      await this.adapter.run(id, action, request, progress);
    } catch (error) {
      const result = previousRequest(this.projects.get(id), request, action);
      if (result?.status === 'unknown') return result;
      throw error;
    }
    const result = previousRequest(this.projects.get(id), request, action);
    if (!result) throw new HttpError(503, '无法确认 Sandbox 操作结果');
    return result;
  }

  async getCapabilities(id: string) {
    const project = this.projects.get(id);
    const runtime = project.executionMode === 'sandbox' ? this.runtime : undefined;
    const box = project.sandbox;
    const observed = runtime && box ? await querySandbox(runtime, box, true) : undefined;
    const state = observed?.status ?? 'unknown';
    const support = (implemented: unknown) => !implemented ? 'unsupported' : box && state === 'unknown' ? 'unknown' : 'supported';
    return { provider: 'cellbox', boxRef: boxRef(box), state,
      observedAt: state === 'unknown' ? undefined : observed?.observedAt ?? new Date().toISOString(),
      generation: state === 'unknown' ? undefined : observed?.generation,
      create: support(runtime?.rebuild), checkpoint: support(observed?.checkpointSupported !== false && runtime?.checkpoint),
      resume: support(runtime?.resume), release: support(runtime?.release) } as const;
  }

  /** Only provider-created candidates or confirmed release results cross this boundary. */
  async setBinding(id: string, expected: BoxRef | null, next: BoxRef | null, evidence: SandboxState,
    restore = false, image?: ProjectImageSelection) {
    if (!this.runtime || !this.adapter) throw new SandboxNotConfiguredError();
    const project = this.projects.get(id);
    if (project.executionMode !== 'sandbox' || expected && expected.provider !== 'cellbox'
        || !sameBox(next ?? expected, boxRef(evidence)) || evidence.workingDirectory !== project.workingDirectory)
      throw new HttpError(409, 'Sandbox 引用或工作目录不匹配');
    const current = boxRef(project.sandbox);
    if (!sameBox(current, expected)) {
      if (sameBox(current, next)) return;
      throw new HttpError(409, '项目 Sandbox 引用已变化');
    }
    if (next && evidence.ownerKey && evidence.ownerKey !== project.sandboxOwnerKey
        && evidence.ownerKey !== `project:${id}` && !evidence.ownerKey.startsWith(`project:${id}:`))
      throw new HttpError(409, 'Sandbox 所有者与项目不匹配');
    if (next) await this.adapter.save(id, evidence, restore, image, expected?.boxId ?? null);
    else await this.projects.releaseSandbox(id, evidence);
  }
}

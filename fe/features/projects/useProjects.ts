import { useCallback, useRef, useState } from 'react';
import { PROJECT_OPERATION_WAIT_MS, type ProjectReadOptions, type ProjectSandboxOperation, type ProjectStatus, type ProjectSummary, type ProjectType } from '../../../protocol/types';
import { projectAwakePath } from '../../../protocol/resume-types';
import { projectLifecyclePath, type ProjectArchiveRequest, type ProjectRestoreRequest } from '../../../protocol/project-lifecycle';
import type { ProjectResumeError, ProjectResumeProgress } from '../../../protocol/resume-types';
import { api, ApiError } from '../../lib/api';
import { resumeProjectSandbox as requestResumeProjectSandbox, ResumeRequestError } from '../../lib/project-resume';

export type ProjectValues = { agentProfileId?: string; name: string; requirementUrl: string | null; type: ProjectType; imageId?: string; imageVersionId?: string };
export type ProjectUpdate = Partial<Omit<ProjectValues, 'imageId' | 'imageVersionId'>> & { status?: ProjectStatus };
export interface ProjectResumeTimeline {
  requestId: string;
  status: 'running' | 'completed' | 'failed' | 'unknown';
  progress: ProjectResumeProgress[];
  error?: ProjectResumeError;
}

export function useProjects() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [hasProjectIndex, setHasProjectIndex] = useState(false);
  const [resumeTimelines, setResumeTimelines] = useState<Record<string, ProjectResumeTimeline>>({});
  const resumeRequests = useRef(new Map<string, string>());
  const detailReads = useRef(new Map<string, symbol>());
  const awakeRequests = useRef(new Map<string, Promise<ProjectSummary>>());
  const [wakingProjects, setWakingProjects] = useState<string[]>([]);
  const sequence = useRef(0);
  const refreshing = useRef<Promise<ProjectSummary[]> | null>(null);
  const refreshProjects = useCallback(() => {
    if (refreshing.current) return refreshing.current;
    const current = ++sequence.current;
    const request = api<ProjectSummary[]>('/api/projects').then(list => {
      if (current === sequence.current) { setProjects(list); setHasProjectIndex(true); }
      return list;
    }).finally(() => { if (refreshing.current === request) refreshing.current = null; });
    refreshing.current = request;
    return request;
  }, []);
  const storeProject = useCallback((project: ProjectSummary, preserveInstallation = false) => {
    // A detail GET started before this update can still report the old paused Box.
    detailReads.current.delete(project.id);
    sequence.current++;
    setProjects(current => {
      const previous = current.find(item => item.id === project.id);
      const next = { ...project };
      // The project index owns the retention policy and its read error.
      if (previous && project.backupPolicy === undefined && project.backupPolicyError === undefined) {
        next.backupPolicy = previous.backupPolicy;
        next.backupPolicyError = previous.backupPolicyError;
      }
      // PATCH returns the project without the GET-only installation metadata.
      if (preserveInstallation && !project.agentInstallation && project.sandbox && project.sandbox.id === previous?.sandbox?.id) {
        next.agentInstallation = previous?.agentInstallation;
      }
      return [next, ...current.filter(item => item.id !== project.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
    return project;
  }, []);
  const createProject = useCallback(async (values: ProjectValues) => storeProject(
    await api<ProjectSummary>('/api/projects', { method: 'POST', body: JSON.stringify({ ...values, runtimeType: 'cellbox' }) }),
  ), [storeProject]);
  const refreshProject = useCallback(async (id: string, signal?: AbortSignal, options?: ProjectReadOptions) => {
    const query = options?.waitForOperation ? `?${new URLSearchParams({
      waitForOperation: options.waitForOperation, waitMs: String(options.waitMs ?? PROJECT_OPERATION_WAIT_MS),
    })}` : '';
    const token = Symbol();
    detailReads.current.set(id, token);
    try {
      const project = await api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}${query}`, { signal });
      signal?.throwIfAborted();
      if (detailReads.current.get(id) === token) storeProject(project);
      return project;
    } finally {
      if (detailReads.current.get(id) === token) detailReads.current.delete(id);
    }
  }, [storeProject]);
  const enterProject = refreshProject;
  const ensureProjectAwake = useCallback((id: string) => {
    const pending = awakeRequests.current.get(id);
    if (pending) return pending;
    setWakingProjects(current => [...current, id]);
    const request = api<ProjectSummary>(projectAwakePath(id), { method: 'POST' })
      .then(storeProject)
      .catch(async error => {
        await refreshProject(id).catch(() => undefined);
        throw error;
      })
      .finally(() => {
        awakeRequests.current.delete(id);
        setWakingProjects(current => current.filter(projectId => projectId !== id));
      });
    awakeRequests.current.set(id, request);
    return request;
  }, [refreshProject, storeProject]);
  const updateProject = useCallback(async (id: string, values: ProjectUpdate) => storeProject(
    await api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(values) }),
    true,
  ), [storeProject]);
  const deleteProject = useCallback(async (id: string) => {
    sequence.current++;
    const operation: ProjectSandboxOperation = { kind: 'delete', phase: '提交删除请求', status: 'running', updatedAt: new Date().toISOString() };
    setProjects(current => current.map(project => project.id === id ? { ...project, status: 'deleting', sandboxOperation: operation } : project));
    try {
      await api<{ ok: true }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
      detailReads.current.delete(id);
      sequence.current++;
      setProjects(current => current.filter(project => project.id !== id));
    } catch (error) {
      let refreshed: ProjectSummary | undefined;
      try { refreshed = await refreshProject(id); }
      catch (refreshError) {
        if (refreshError instanceof ApiError && refreshError.status === 404) {
          detailReads.current.delete(id);
          sequence.current++;
          setProjects(current => current.filter(project => project.id !== id));
        }
      }
      if (!refreshed?.sandboxOperation || refreshed.sandboxOperation.kind !== 'delete') {
        setProjects(current => current.map(project => project.id === id ? { ...project, sandboxOperation: {
          ...operation, status: !(error instanceof ApiError) || ['UNKNOWN_OUTCOME', 'TRANSPORT'].includes(error.code ?? '') ? 'unknown' : 'failed',
          errorCode: error instanceof ApiError ? error.code : undefined,
          error: error instanceof Error ? error.message : '删除结果未知，请刷新状态后决定下一步。',
        } } : project));
      }
      throw error;
    }
  }, [refreshProject]);
  const runSandboxOperation = useCallback(async (id: string, kind: ProjectSandboxOperation['kind'], request: () => Promise<ProjectSummary>) => {
    sequence.current++;
    const operation: ProjectSandboxOperation = { kind, phase: '提交请求', status: 'running', updatedAt: new Date().toISOString() };
    setProjects(current => current.map(project => project.id === id ? { ...project, sandboxOperation: operation } : project));
    try { return storeProject(await request()); }
    catch (error) {
      setProjects(current => current.map(project => project.id === id ? { ...project, sandboxOperation: {
        ...operation, status: !(error instanceof ApiError) || ['UNKNOWN_OUTCOME', 'TRANSPORT'].includes(error.code ?? '') ? 'unknown' : 'failed', errorCode: error instanceof ApiError ? error.code : undefined, error: error instanceof Error ? error.message : '请求结果未知，请查询状态后决定下一步。',
      } } : project));
      throw error;
    }
    finally { await refreshProjects().catch(() => undefined); }
  }, [refreshProjects, storeProject]);
  const createSandbox = useCallback((id: string) => runSandboxOperation(id, 'create', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/sandbox/create`, { method: 'POST' }),
  ), [runSandboxOperation]);
  const restoreSandbox = useCallback((id: string, imageVersionId?: string) => runSandboxOperation(id, 'restore', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/sandbox/restore`, { method: 'POST', body: JSON.stringify(imageVersionId ? { imageVersionId } : {}) }),
  ), [runSandboxOperation]);
  const releaseSandbox = useCallback((id: string) => runSandboxOperation(id, 'release', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/sandbox/release`, { method: 'POST' }),
  ), [runSandboxOperation]);
  const resumeSandbox = useCallback(async (id: string) => {
    const waking = awakeRequests.current.get(id);
    if (waking) return waking;
    sequence.current++;
    const requestId = crypto.randomUUID();
    resumeRequests.current.set(id, requestId);
    const operation: ProjectSandboxOperation = { kind: 'resume', phase: '提交请求', status: 'running', updatedAt: new Date().toISOString() };
    setProjects(current => current.map(project => project.id === id ? { ...project, sandboxOperation: operation } : project));
    setResumeTimelines(current => ({ ...current, [id]: { requestId, status: 'running', progress: [] } }));
    const isCurrent = () => resumeRequests.current.get(id) === requestId;
    try {
      const project = await requestResumeProjectSandbox(id, progress => {
        if (!isCurrent()) return;
        setResumeTimelines(current => {
          const timeline = current[id];
          if (!timeline || timeline.requestId !== requestId) return current;
          const lastSequence = timeline.progress.at(-1)?.sequence ?? 0;
          if (progress.sequence <= lastSequence) return current;
          return { ...current, [id]: { ...timeline, progress: [...timeline.progress, progress] } };
        });
      });
      if (isCurrent()) {
        storeProject(project);
        setResumeTimelines(current => {
          const timeline = current[id];
          return !timeline || timeline.requestId !== requestId ? current
            : { ...current, [id]: { ...timeline, status: 'completed' } };
        });
      }
      return project;
    } catch (error) {
      if (isCurrent()) {
        const knownFailure = error instanceof ResumeRequestError && error.outcome === 'failed';
        const details = error instanceof ResumeRequestError ? error.details : undefined;
        const fallback = error instanceof Error ? error.message : '恢复结果未知';
        const failure: ProjectResumeError = details ?? {
          message: knownFailure ? fallback : `${fallback}；请查询项目状态，本次不会自动重试。`,
          status: 0,
          at: new Date().toISOString(),
          elapsedMs: 0,
        };
        setResumeTimelines(current => {
          const timeline = current[id];
          return !timeline || timeline.requestId !== requestId ? current
            : { ...current, [id]: { ...timeline, status: knownFailure ? 'failed' : 'unknown', error: failure } };
        });
        setProjects(current => current.map(item => item.id === id && item.sandboxOperation?.kind === 'resume'
          ? { ...item, sandboxOperation: { ...item.sandboxOperation, status: knownFailure ? 'failed' : 'unknown', error: failure.message, errorCode: failure.code, updatedAt: failure.at } }
          : item));
      }
      throw error;
    } finally {
      if (isCurrent()) resumeRequests.current.delete(id);
      await refreshProjects().catch(() => undefined);
    }
  }, [refreshProjects, storeProject]);
  const upgradeHarness = useCallback((id: string) => runSandboxOperation(id, 'refresh', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/sandbox/refresh-runtime`, { method: 'POST' }),
  ), [runSandboxOperation]);
  const checkpointSandbox = useCallback((id: string) => runSandboxOperation(id, 'checkpoint', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/sandbox/checkpoint`, { method: 'POST' }),
  ), [runSandboxOperation]);
  const backupSandbox = useCallback((id: string) => runSandboxOperation(id, 'backup', () =>
    api<ProjectSummary>(`/api/projects/${encodeURIComponent(id)}/backup`, { method: 'POST' }),
  ), [runSandboxOperation]);
  const runProjectLifecycle = useCallback(async (id: string, action: 'archive' | 'restore', input: ProjectArchiveRequest | ProjectRestoreRequest) => {
    detailReads.current.delete(id);
    sequence.current++;
    try {
      return storeProject(await api<ProjectSummary>(projectLifecyclePath(id, action), { method: 'POST', body: JSON.stringify(input) }));
    } finally { await refreshProjects().catch(() => undefined); }
  }, [refreshProjects, storeProject]);
  const archiveProject = useCallback((id: string, options: ProjectArchiveRequest = {}) =>
    runProjectLifecycle(id, 'archive', options), [runProjectLifecycle]);
  const restoreProject = useCallback((id: string, imageVersionId?: string) =>
    runProjectLifecycle(id, 'restore', imageVersionId ? { imageVersionId } : {}), [runProjectLifecycle]);
  return { projects, hasProjectIndex, resumeTimelines, wakingProjects, ensureProjectAwake, refreshProjects, refreshProject, enterProject, createProject, updateProject, deleteProject, createSandbox, restoreSandbox, releaseSandbox, resumeSandbox, checkpointSandbox, upgradeHarness, backupSandbox, archiveProject, restoreProject };
}

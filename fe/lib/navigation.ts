import type { ProjectSummary, SessionSummary } from '../../protocol/types';
import { canEnterProject, canReadArchivedWslProject } from '../../util/project-sandbox';

export type Page = 'chat' | 'sandboxes' | 'projects' | 'defects' | 'skills' | 'files' | 'favorites' | 'connections' | 'api-resources' | 'images' | 'harness' | 'memory' | 'knowledge' | 'reports';
export type Selection = { sessionId: string | null; projectId: string | null };
type Route = Selection & { page: Page; hashSearch?: string; projectManage?: true; explicit: boolean; invalid: boolean };
const canOpenProject = (project: ProjectSummary) => canEnterProject(project) || canReadArchivedWslProject(project);
const pages: Page[] = ['sandboxes', 'projects', 'defects', 'skills', 'files', 'favorites', 'connections', 'api-resources', 'images', 'harness', 'memory', 'knowledge', 'reports'];

export function readRoute(location: Pick<Location, 'hash' | 'pathname'> = window.location): Route {
  const manage = /^\/projects\/([A-Za-z0-9_-]{1,100})\/manage\/?$/.exec(location.pathname);
  if (manage) return {
    page: 'projects', projectId: manage[1], projectManage: true,
    sessionId: null, explicit: true, invalid: false,
  };
  const hash = location.hash.slice(1).split('?', 1)[0];
  const page: Page = hash === 'models' ? 'files' : pages.includes(hash as Page) ? hash as Page : 'chat';
  const match = /^\/(sessions|projects)\/([A-Za-z0-9_-]{1,100})\/?$/.exec(location.pathname);
  return {
    page,
    ...(page === 'skills' ? { hashSearch: location.hash.slice('#skills'.length) } : {}),
    sessionId: match?.[1] === 'sessions' ? match[2] : null,
    projectId: match?.[1] === 'projects' ? match[2] : null,
    explicit: location.pathname !== '/',
    invalid: location.pathname !== '/' && !match,
  };
}

export function routeUrl(page: Page, selection: Selection, hashSearch = '', projectManage = false): string {
  if (projectManage && selection.projectId) return `/projects/${encodeURIComponent(selection.projectId)}/manage`;
  const path = selection.sessionId ? `/sessions/${encodeURIComponent(selection.sessionId)}`
    : selection.projectId ? `/projects/${encodeURIComponent(selection.projectId)}` : '/';
  return path + (page === 'chat' ? '' : `#${page}${page === 'skills' ? hashSearch : ''}`);
}

export function resolveSelection(route: ReturnType<typeof readRoute>, sessions: SessionSummary[], projects: ProjectSummary[]): Selection & { error?: string } {
  if (route.invalid) return { sessionId: null, projectId: null, error: '链接路径无效，请从项目列表选择项目或会话。' };
  if (route.projectManage) return { sessionId: null, projectId: route.projectId };
  if (route.sessionId) {
    const session = sessions.find(item => item.id === route.sessionId);
    const project = projects.find(item => item.id === session?.projectId);
    if (!session || !project) {
      return { sessionId: null, projectId: null, error: '链接中的会话不存在或已删除，请从项目列表选择会话。' };
    }
    if (!canOpenProject(project)) {
      return { sessionId: null, projectId: null, error: '项目已归档或未处于使用中状态，请先在项目管理中恢复。' };
    }
    return { sessionId: session.id, projectId: session.projectId! };
  }
  if (route.projectId) {
    const project = projects.find(item => item.id === route.projectId);
    if (!project) return { sessionId: null, projectId: null, error: '链接中的项目不存在或已删除，请从项目列表选择项目。' };
    return !canOpenProject(project)
      ? { sessionId: null, projectId: null, error: '项目已归档或未处于使用中状态，请先在项目管理中恢复。' }
      : { sessionId: null, projectId: route.projectId };
  }
  const activeProjects = projects.filter(canEnterProject);
  const saved = sessions.find(item => item.id === localStorage.getItem('codex-session')
    && activeProjects.some(project => project.id === item.projectId));
  return {
    sessionId: saved?.id ?? null,
    projectId: saved?.projectId ?? activeProjects.find(item => item.id === localStorage.getItem('codex-project'))?.id
      ?? activeProjects[0]?.id ?? null,
  };
}

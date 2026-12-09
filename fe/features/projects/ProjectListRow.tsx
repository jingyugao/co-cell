import { useId, type ReactNode } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { ProjectSummary } from '../../../protocol/types';
import { projectDisplayName } from '../../../util/project-types';
import { projectPrimaryAction, projectLifecycleStatus, type ProjectPrimaryAction } from './project-primary-action';
import { ProjectStatusBadges } from './ProjectStatusBadges';

const primaryLabels: Record<ProjectPrimaryAction, string> = {
  open: '进入项目',
  resume: '恢复运行',
  create: '新建 Sandbox',
  restore: '从备份恢复',
  review: '查看状态',
  reactivate: '恢复使用中',
};

type Props = {
  project: ProjectSummary;
  agents: readonly AgentProfile[];
  busy: boolean;
  error?: string;
  details?: ReactNode;
  onOpenWorkspace: (id: string) => void;
  onOpenDetails: (id: string) => void;
  onPrimaryAction: (action: Exclude<ProjectPrimaryAction, 'open' | 'review'>) => void;
};

export function ProjectListRow({ project, agents, busy, error, details, onOpenWorkspace, onOpenDetails, onPrimaryAction }: Props) {
  const detailsId = useId();
  const displayName = projectDisplayName(project);
  const action = projectPrimaryAction(project);
  const label = action === 'restore' && projectLifecycleStatus(project) === 'archived' ? '恢复项目'
    : action === 'create' && project.sandbox?.creation ? '重试创建' : primaryLabels[action];
  const installed = project.agentInstallation;
  const agentId = installed?.agentId ?? project.agentProfileId ?? 'default';
  const agentName = agents.find(agent => agent.id === agentId)?.name ?? (agentId === 'default' ? '默认 Agent' : agentId);
  const box = project.sandbox;
  const image = box?.image;
  const imageSelection = project.imageSelection;
  const boxSummary = image ? image.version ?? image.reference
    : imageSelection ? imageSelection.imageName : box?.template;
  const requirementUrl = project.requirementUrl;
  const hasDetails = Boolean(details);

  function handlePrimary() {
    if (action === 'open') onOpenWorkspace(project.id);
    else if (action === 'review') onOpenDetails(project.id);
    else onPrimaryAction(action);
  }

  return <article className="project-list-row" aria-label={displayName}>
    <div className="project-list-identity">
      <h2><button type="button" className="project-title-button" aria-expanded={hasDetails} aria-controls={detailsId}
        onClick={() => onOpenDetails(project.id)}>{displayName}</button></h2>
      {requirementUrl && /^https?:\/\//i.test(requirementUrl) &&
        <a className="project-requirement" href={requirementUrl} target="_blank" rel="noopener noreferrer" title={requirementUrl}>飞书需求 ↗</a>}
      {!requirementUrl && project.type === 2 && <span className="project-requirement">飞书需求待绑定</span>}
    </div>
    <div className="project-list-summary">
      <ProjectStatusBadges project={project} />
      <div className="project-list-meta">
        <span>Agent <strong>{agentName}</strong>{installed
          ? <code title={installed.revision}>{installed.revision.slice(0, 8)}</code>
          : <span title="当前没有 Agent 安装记录">（已选）</span>}</span>
        {project.executionMode === 'sandbox' && <span>Box <strong>{boxSummary ?? '系统默认镜像'}</strong>
          {box && <code title={box.id} aria-label={`Box ID ${box.id}`}>{box.id.slice(0, 6)}</code>}</span>}
        <span>{project.sessionCount} 个会话</span>
      </div>
    </div>
    <div className="project-list-actions">
      <button type="button" className="primary-button" disabled={busy} onClick={handlePrimary}
        aria-expanded={action === 'review' ? hasDetails : undefined}
        aria-controls={action === 'review' ? detailsId : undefined}>{busy ? '处理中…' : label}</button>
      <button type="button" className="secondary-button" aria-expanded={hasDetails} aria-controls={detailsId}
        onClick={() => onOpenDetails(project.id)}>更多</button>
    </div>
    <div id={detailsId} className="project-list-more" role="group" aria-label="更多项目操作" hidden={!hasDetails}>{details}</div>
    {error && <p className="project-error" role="alert">{error}</p>}
  </article>;
}

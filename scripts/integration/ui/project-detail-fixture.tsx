import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionSummary } from '../../../protocol/types';
import ProjectDetailPage from '../../../fe/features/projects/ProjectDetailPage';
import type { ProjectAgentOption } from '../../../fe/features/projects/ProjectConfigurationPanel';
import { useProjects } from '../../../fe/features/projects/useProjects';
import '../../../fe/styles.css';

type Props = { id: string; sessions: SessionSummary[]; agents: ProjectAgentOption[] };

function Fixture({ id, sessions, agents }: Props) {
  const data = useProjects();
  const [opened, setOpened] = useState('');
  useEffect(() => { void data.refreshProjects(); }, [data.refreshProjects]);
  const project = data.projects.find(value => value.id === id);
  return <>
    {project && <ProjectDetailPage project={project} sessions={sessions} agents={agents} resumeTimeline={data.resumeTimelines[id]}
      onRefresh={() => data.refreshProject(id)} onUpdate={data.updateProject} onDelete={data.deleteProject}
      onCreateSandbox={data.createSandbox} onRestoreSandbox={data.restoreSandbox}
      onReleaseSandbox={data.releaseSandbox} onResumeSandbox={data.resumeSandbox}
      onCheckpointSandbox={data.checkpointSandbox} onUpgradeHarness={data.upgradeHarness}
      onBackupSandbox={data.backupSandbox} onArchiveProject={data.archiveProject} onRestoreProject={data.restoreProject}
      onOpenProject={value => setOpened(`project:${value}`)} onOpenSession={value => setOpened(`session:${value}`)}
      onOpenDefects={value => setOpened(`defects:${value}`)}
      onOpenFile={value => setOpened(`file:${value.projectId}:${value.path}`)} onBack={() => setOpened('back')} />}
    <output aria-label="打开目标" style={{ overflowWrap: 'anywhere' }}>{opened}</output>
  </>;
}

export function mountProjectDetail(element: HTMLElement, props: Props) {
  createRoot(element).render(<Fixture {...props} />);
}

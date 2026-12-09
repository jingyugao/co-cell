import { createRoot } from 'react-dom/client';
import AgentBuilder from './AgentBuilder';
import AgentManagement from './AgentManagement';
import ProjectsPage from '../projects/ProjectsPage';
import type { AppConfig, ProjectSummary } from '../../../protocol/types';
import '../../styles.css';

export function mountAgentBuilder(element: HTMLElement) {
  createRoot(element).render(<AgentBuilder onBack={() => {}} onDirtyChange={() => {}} onReleased={() => {}} />);
}

export function mountAgentManagement(element: HTMLElement) {
  createRoot(element).render(<AgentManagement projects={[]} onMenu={() => {}} onDirtyChange={() => {}} />);
}

export function mountProjects(element: HTMLElement) {
  const project = { id: 'fixture', name: 'Fixture', executionMode: 'sandbox', workingDirectory: '/workspace',
    requirementUrl: null, sessionCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as ProjectSummary;
  const result = async () => project;
  createRoot(element).render(<ProjectsPage projects={[]} config={{ sandbox: { enabled: true } } as AppConfig} loading={false}
    onRefresh={result} onCreate={result} onUpdate={result} onDelete={async () => {}} onCreateSandbox={result}
    onRestoreSandbox={result} onRestoreProject={result} onReleaseSandbox={result} onResumeSandbox={result} onCheckpointSandbox={result}
    onUpgradeHarness={result} onBackupSandbox={result} onArchiveProject={result} onOpenProject={() => {}}
    onMenu={() => {}} onBack={() => {}} />);
}

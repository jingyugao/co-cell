import { useState } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { ProjectSummary } from '../../../protocol/types';
import { isCellboxProject, projectRuntimeType } from '../../../util/project-sandbox';
import RestoreVersionPicker from '../images/RestoreVersionPicker';
import type { ProjectEnvironmentCallbacks, projectEnvironmentState, RunProjectAction } from './ProjectEnvironmentPanel';
import { formatProjectBackupDate } from './ProjectStatusBadges';
import type { ProjectUpdate } from './useProjects';

export type ProjectAgentOption = Pick<AgentProfile, 'id' | 'name' | 'revision' | 'release'>;

type Props = {
  project: ProjectSummary;
  agents: readonly ProjectAgentOption[];
  environment: ReturnType<typeof projectEnvironmentState>;
  busy: boolean;
  run: RunProjectAction;
  onUpdate: (id: string, values: ProjectUpdate) => Promise<ProjectSummary>;
  onDelete: (id: string) => Promise<void>;
  onEditToolGrants: () => void;
} & Pick<ProjectEnvironmentCallbacks, 'onCreateSandbox' | 'onRestoreSandbox'>;

export function ProjectRestoreControls({ project, label, disabled, disabledReason, onRestore }: {
  project: ProjectSummary;
  label: string;
  disabled: boolean;
  disabledReason?: string;
  onRestore: (imageVersionId?: string) => void;
}) {
  const [chooseVersion, setChooseVersion] = useState(false);
  const [restoreVersion, setRestoreVersion] = useState('');
  const { imageSelection, latestBackup } = project;
  if (!latestBackup) return null;
  return <>
    <p>恢复默认使用{imageSelection ? '原仓库' : '系统默认镜像'}的最新成功版本。文件和对话历史从备份恢复，服务需要重新启动。</p>
    {imageSelection && chooseVersion && <RestoreVersionPicker imageId={imageSelection.imageId}
      disabled={disabled} value={restoreVersion} onChange={setRestoreVersion} />}
    <div className="project-detail-actions">
      {imageSelection && <button type="button" className="secondary-button" disabled={disabled}
        aria-expanded={chooseVersion} onClick={() => setChooseVersion(value => !value)}>选择恢复版本</button>}
      <button type="button" className="primary-button" disabled={disabled} title={disabledReason} onClick={() => {
        const message = `将使用 ${formatProjectBackupDate(latestBackup.createdAt)} 的最新备份恢复项目。该时间之后未备份的文件和对话上下文可能无法恢复。恢复会创建新的 Sandbox 和新的挂载盘，原挂载盘保留；服务进程需要重新启动。`;
        if (window.confirm(message)) onRestore(restoreVersion || undefined);
      }}>{label}</button>
    </div>
  </>;
}

function BoxConfiguration({ project, environment, busy, run, onCreateSandbox, onRestoreSandbox }: Pick<Props,
  'project' | 'environment' | 'busy' | 'run' | 'onCreateSandbox' | 'onRestoreSandbox'>) {
  const { sandbox, imageSelection, latestBackup } = project;
  const create = environment.actions.find(action => action.id === 'create');
  const restore = environment.actions.find(action => action.id === 'restore');
  const hasRetainedMounts = Boolean(project.sandboxMounts?.length);

  return <section className="project-detail-card" aria-label="运行配置">
    <h2>运行配置</h2>
    <dl className="project-detail-fields">
      <div><dt>工作目录</dt><dd><code>{project.workingDirectory}</code></dd></div>
      {isCellboxProject(project) && <>
        <div><dt>当前 Box 镜像</dt><dd>{sandbox?.image ? <code>{sandbox.image.reference}</code> : sandbox ? '未上报' : '暂无 Box'}</dd></div>
        {sandbox?.image?.version && <div><dt>当前 Box 镜像版本</dt><dd>{sandbox.image.version}</dd></div>}
        <div><dt>当前 Box 修订版本</dt><dd>{sandbox?.image?.revisionId ? <code>{sandbox.image.revisionId}</code> : '未记录'}</dd></div>
        <div><dt>镜像仓库</dt><dd>{imageSelection?.imageName ?? '系统默认镜像'}{imageSelection?.migrationRequired && ' · 需要迁移'}</dd></div>
      </>}
    </dl>
    {create && <p>新建 Sandbox 使用所选镜像的最新成功版本{hasRetainedMounts && '，并复用保留的挂载盘；可直接备份保留的挂载盘'}。</p>}
    {create && <div className="project-detail-actions"><button type="button" className="secondary-button" disabled={busy || Boolean(create.disabledReason)}
      title={create.disabledReason} onClick={() => void run(create.label, () => onCreateSandbox(project.id))}>{create.label}</button></div>}
    {restore && latestBackup && <ProjectRestoreControls project={project} label={restore.label}
      disabled={busy || Boolean(restore.disabledReason)} disabledReason={restore.disabledReason}
      onRestore={version => void run(restore.label, () => onRestoreSandbox(project.id, version))} />}
  </section>;
}

export default function ProjectConfigurationPanel({ project, agents, environment, busy, run, onUpdate, onDelete,
  onEditToolGrants, onCreateSandbox, onRestoreSandbox }: Props) {
  const selectedId = project.agentProfileId ?? 'default';
  const selected = agents.find(agent => agent.id === selectedId);
  const installation = project.agentInstallation;
  const installed = agents.find(agent => agent.id === installation?.agentId);
  const pendingRevision = Boolean(installation?.revision && selected?.revision && installation.revision !== selected.revision);
  const canEdit = environment.active || environment.archived;
  const blocked = busy || environment.projectPending;
  const wsl = projectRuntimeType(project) === 'wsl';

  function deleteProject() {
    if (blocked || !environment.completed || environment.backupPending || environment.hasTask) return;
    const message = '删除后项目会从列表移除。系统会先将工作区磁盘数据备份到 S3，备份成功后才清理 Sandbox、挂载盘、会话和项目。运行中的 Sandbox 会先暂停。删除不会使用旧备份兜底；如果当前环境无法生成最新备份（例如已释放环境），删除会失败并保留项目。确认删除？';
    if (window.confirm(wsl ? '删除 CoCell 项目和网页会话记录？WSL 工作区、原生对话和凭据会保留。' : message))
      void run('删除项目', () => onDelete(project.id));
  }

  return <>
    {!wsl && <section className="project-detail-card" aria-label="Agent 配置">
      <h2>Agent 配置</h2>
      <dl className="project-detail-fields">
        <div><dt>已选 Agent</dt><dd>{selected?.name ?? (selectedId === 'default' ? '默认 Agent' : selectedId)}</dd></div>
        <div><dt>目录修订版本</dt><dd>{selected?.revision ? <code>{selected.revision}</code> : '未记录'}</dd></div>
        {selected?.release && <div><dt>Release</dt><dd><code>{selected.release.digest}</code></dd></div>}
        {installation && <div><dt>已安装 Agent</dt><dd>{installed?.name ?? installation.agentId}</dd></div>}
        <div><dt>已安装修订版本</dt><dd>{installation?.revision ? <code>{installation.revision}</code> : '未记录'}</dd></div>
      </dl>
      {pendingRevision && <p className="project-message" role="status">有配置待应用</p>}
      {canEdit && agents.length > 0 && <label className="project-detail-select">项目 Agent
        <select disabled={blocked} value={selectedId} onChange={event => {
          const agentProfileId = event.target.value;
          if (agentProfileId !== selectedId) void run('切换 Agent', () => onUpdate(project.id, { agentProfileId }));
        }}>
          {!selected && <option value={selectedId} disabled>{selectedId === 'default' ? '默认 Agent' : selectedId}</option>}
          {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}{agent.release ? ` · ${agent.release.digest.slice(0, 19)}` : ''}</option>)}
        </select>
      </label>}
      {canEdit && <div className="project-detail-actions">
        <button type="button" className="secondary-button" disabled={busy || environment.projectUnconfirmed} onClick={onEditToolGrants}>工具权限</button>
      </div>}
    </section>}
    <BoxConfiguration key={project.imageSelection?.imageId ?? ''} project={project} environment={environment} busy={busy}
      run={run} onCreateSandbox={onCreateSandbox} onRestoreSandbox={onRestoreSandbox} />
    {environment.completed && <section className="project-detail-card project-detail-danger" aria-label="危险操作">
      <h2>危险操作</h2>
      <button type="button" className="secondary-button" disabled={blocked || environment.backupPending || environment.hasTask}
        onClick={deleteProject}>删除项目</button>
    </section>}
  </>;
}

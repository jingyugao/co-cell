import { useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { ProjectSummary } from '../../../protocol/types';
import { projectRuntimeType } from '../../../util/project-sandbox';
import { projectEnvironmentState } from '../projects/ProjectEnvironmentPanel';
import ProjectToolGrants from '../projects/ProjectToolGrants';
import ApiResourceManager from './ApiResourceManager';
import RoleManager from './RoleManager';
import ScriptManager from './ScriptManager';
import ToolManager from './ToolManager';
import { DraftGuardProvider, useDraftGuard } from './DraftGuard';
import type { DraftAggregate } from './DraftGuard';
import './ConnectionsPage.css';

const tabs = [
  { id: 'resources', label: '服务与认证' }, { id: 'roles', label: '角色权限' }, { id: 'projects', label: '项目授权' },
  { id: 'advanced', label: '高级' },
] as const;
type Tab = typeof tabs[number]['id'];
type Props = { projects: ProjectSummary[]; resourcePage: boolean; onResourcePage: (show: boolean) => boolean; onMenu: () => void; onBack: () => void; onStatusChange: (status: DraftAggregate) => void };
export default function ConnectionsPage(props: Props) {
  return <DraftGuardProvider onStatusChange={props.onStatusChange}><ConnectionsContent {...props} /></DraftGuardProvider>;
}

function ConnectionsContent({ projects, onMenu, onBack, resourcePage, onResourcePage }: Props) {
  const [toolTab, setToolTab] = useState<Exclude<Tab, 'resources'>>('advanced');
  const activeTab = resourcePage ? 'resources' : toolTab;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const draftGuard = useDraftGuard();
  function selectTab(next: Tab) {
    if (next === activeTab) return true;
    if (next === 'resources') return onResourcePage(true);
    if (resourcePage ? !onResourcePage(false) : draftGuard && !draftGuard.canLeave()) return false;
    setToolTab(next);
    return true;
  }
  function moveTab(event: KeyboardEvent<HTMLButtonElement>) {
    const current = tabs.findIndex(tab => tab.id === activeTab);
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (current + 1) % tabs.length
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (current + tabs.length - 1) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    if (selectTab(tabs[next].id)) tabRefs.current[next]?.focus();
  }
  return <main className="main-pane connections-page">
    <header className="topbar"><button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}>☰</button><div className="breadcrumbs"><span>系统管理</span><span>/</span><strong>API 管理</strong></div><button className="secondary-button" onClick={onBack}>返回对话</button></header>
    <div className="connections-scroll"><div className="api-management">
      <div className="connections-tabs" role="tablist" aria-label="API 管理">
        {tabs.map((tab, index) => <button key={tab.id} ref={element => { tabRefs.current[index] = element; }}
          id={`connections-${tab.id}-tab`} type="button" role="tab" aria-selected={activeTab === tab.id}
          aria-controls={`connections-${tab.id}-panel`} tabIndex={activeTab === tab.id ? 0 : -1}
          onKeyDown={moveTab} onClick={() => selectTab(tab.id)}>{tab.label}</button>)}
      </div>
      <section id={`connections-${activeTab}-panel`} className="connections-tab-panel" role="tabpanel" aria-labelledby={`connections-${activeTab}-tab`}>
        {activeTab === 'projects' && <ProjectAuthorization projects={projects} />}
        {activeTab === 'advanced' && <AdvancedSettings />}
        {activeTab === 'roles' && <RoleManager />}
        {activeTab === 'resources' && <ApiResourceManager />}
      </section>
    </div></div>
  </main>;
}

function AdvancedSettings() {
  const [scripts, setScripts] = useState(false);
  const guard = useDraftGuard();
  return <>
    <div className="api-advanced" role="group" aria-label="高级设置">
      <button type="button" className="secondary-button" aria-pressed={!scripts} onClick={() => {
        if (scripts && guard?.canLeave()) setScripts(false);
      }}>工具管理</button>
      <button type="button" className="secondary-button" aria-pressed={scripts} onClick={() => {
        if (!scripts && guard?.canLeave()) setScripts(true);
      }}>脚本管理</button>
    </div>
    {scripts ? <ScriptManager /> : <ToolManager />}
  </>;
}

function ProjectAuthorization({ projects }: { projects: ProjectSummary[] }) {
  const [selected, setSelected] = useState('');
  const [open, setOpen] = useState(false);
  const editable = projects.filter(project => {
    const { active, archived, projectUnconfirmed } = projectEnvironmentState(project);
    return projectRuntimeType(project) === 'cellbox' && (active || archived) && !projectUnconfirmed;
  });
  const project = editable.find(item => item.id === selected);
  return <section>
    <div className="connections-heading"><div><h2>项目授权</h2>
      <p>为项目选择一个角色。新项目使用默认角色，修改默认角色不会更改已有项目。</p>
    </div></div>
    {editable.length ? <div className="connection-card api-project-picker">
      <label>项目<select value={project?.id ?? ''} onChange={event => setSelected(event.target.value)}>
        <option value="">选择项目</option>
        {editable.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <button className="primary-button" disabled={!project} onClick={() => setOpen(true)}>查看与调整授权</button>
    </div> : <p className="connections-empty">暂无可调整授权的 Cellbox 项目</p>}
    {open && project && <ProjectToolGrants key={project.id} projectId={project.id} name={project.name} onClose={() => setOpen(false)} />}
  </section>;
}

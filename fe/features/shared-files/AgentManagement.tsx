import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { AgentKind, ProjectSummary } from '../../../protocol/types';
import { api, errorMessage } from '../../lib/api';
import FileEditor, { type FileContent, type SharedFile } from './SharedFilesPage';
import AgentHarnessFields, { harnessDraft, harnessInput, harnessLabels } from './AgentHarnessFields';
import AgentSkills from './AgentSkills';
import AgentBuilder from './AgentBuilder';

const agentsPath = '/api/agents';
const bindingNotice = 'Agent 已更新；项目重建 Sandbox 后生效';
const agentPath = (id: string) => `${agentsPath}/${encodeURIComponent(id)}`;
const rulesPreviewLimit = 800;
type FormMode = 'general' | AgentKind | 'create';
type Mode = 'overview' | FormMode | 'files';

export default function AgentManagement({ onMenu, onDirtyChange, projects }: {
  onMenu: () => void;
  onDirtyChange: (dirty: boolean) => void;
  projects: ProjectSummary[];
}) {
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [id, setId] = useState('default');
  const [mode, setMode] = useState<Mode>('overview');
  const [filePath, setFilePath] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [filesDirty, setFilesDirty] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderDirty, setBuilderDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const agent = agents.find(entry => entry.id === id);
  const formOpen = mode !== 'overview' && mode !== 'files';
  const dirty = filesDirty || formOpen || builderDirty;

  const refreshAgents = useCallback(async (signal?: AbortSignal) => {
    const next = await api<AgentProfile[]>(agentsPath, { signal: signal ?? AbortSignal.timeout(20_000) });
    if (!signal?.aborted) setAgents(next);
  }, []);
  const releasePublished = useCallback(() => {
    void refreshAgents().catch(reason => setError(errorMessage(reason)));
  }, [refreshAgents]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void refreshAgents(signal).catch(reason => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [refreshAgents]);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => { scroll.current?.scrollTo({ top: 0 }); }, [mode, id]);

  function discard() {
    return !dirty || window.confirm('放弃未保存的修改？');
  }

  function open(next: Mode, selectedId = id) {
    if (busy || !discard()) return false;
    setMode(next);
    setId(selectedId);
    setFilesDirty(false);
    setError('');
    setNotice('');
    return true;
  }

  async function refresh() {
    if (formOpen && !discard()) return;
    setBusy(true);
    setError('');
    if (formOpen) setMode('overview');
    try {
      await refreshAgents();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function mutate(path: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: object, message = '') {
    if (busy) return false;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await api<AgentProfile>(path, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      setAgents(previous => previous.some(entry => entry.id === saved.id)
        ? previous.map(entry => entry.id === saved.id ? saved : entry)
        : [...previous, saved]);
      setId(saved.id);
      setMode('overview');
      setNotice(message);
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function changeBinding(method: 'POST' | 'PUT' | 'DELETE', skillId: string) {
    if (!agent) return Promise.resolve(false);
    const base = `${agentPath(agent.id)}/skill-bindings`;
    return mutate(method === 'POST' ? base : `${base}/${encodeURIComponent(skillId)}`, method, {
      expectedRevision: agent.revision,
      ...(method === 'POST' ? { skillId } : {}),
    }, bindingNotice);
  }

  return <main className="main-pane shared-files-page">
    <header className="topbar">
      <button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}>☰</button>
      <div className="breadcrumbs"><span>系统管理</span><span>/</span><strong>Agent 管理</strong></div>
    </header>
    <div className="shared-files-scroll" ref={scroll}>
      {builderOpen ? <AgentBuilder onBack={() => setBuilderOpen(false)} onDirtyChange={setBuilderDirty} onReleased={releasePublished} /> : <>
      <div className="shared-files-heading">
        <h1>Agent 管理</h1>
        <div className="agent-actions"><button className="secondary-button" disabled={busy || loading} onClick={() => { if (discard()) { setMode('overview'); setFilesDirty(false); setBuilderOpen(true); } }}>构建 Agent</button>
        <button className="primary-button" disabled={busy || loading} onClick={() => open('create')}>新建 Agent</button></div>
      </div>
      {(error || notice) && <div className="agent-feedback">
        {error && <div className="shared-files-error" role="alert">
          {error}{' '}
          <button className="secondary-button" disabled={busy} onClick={() => void refresh()}>刷新</button>
        </div>}
        {notice && <p className="shared-files-message" role="status">{notice}</p>}
      </div>}
      <div className="agent-layout">
        <section className="agent-list" aria-label="Agent 列表">
          <h2>Agent 列表</h2>
          {agents.length ? <ul>
            {agents.map(entry => <li key={entry.id}>
              <button type="button" disabled={busy} aria-current={entry.id === id ? 'true' : undefined}
                onClick={() => { if (entry.id !== id) open('overview', entry.id); }}>{entry.name}</button>
            </li>)}
          </ul> : <p className="agent-note">{loading ? '正在读取 Agent…' : '暂无 Agent'}</p>}
        </section>
        <div className="agent-workspace">
          {formOpen ? <AgentForm key={mode} mode={mode} agent={agent} busy={busy} onCancel={() => {
            setMode('overview');
            setError('');
          }} onSave={(input, runtimeChanged) => {
            void mutate(mode === 'create' ? agentsPath : agentPath(id),
              mode === 'create' ? 'POST' : 'PATCH', input,
              mode !== 'create' && runtimeChanged ? '运行配置已保存。新安装的 Sandbox 将使用这一版。' : '');
          }} /> : agent && (mode === 'files' ? <>
            <div className="agent-mode-heading">
              <h2>{agent.name}</h2>
              <button className="secondary-button" disabled={busy} onClick={() => open('overview')}>返回概览</button>
            </div>
            <FileEditor key={id} profileId={id} initialPath={filePath} onDirtyChange={setFilesDirty}
              onSaved={refreshAgents} onSyncChange={setBusy} />
          </> : agent.release ? <section className="agent-panel agent-config-form" aria-label="Agent Release">
            <h2>{agent.name}</h2><p>{agent.description}</p><h3>Agent Release</h3>
            <p>Digest <code>{agent.release.digest}</code></p><p>Harness <code>{agent.release.harnessRevision}</code></p>
            <a href={`${agentPath(agent.id)}/release`} target="_blank" rel="noreferrer">查看 Release 清单</a>
          </section> : <AgentOverview key={id} agent={agent} projects={projects} busy={busy} onEdit={open}
            onOpenFiles={path => { if (open('files')) setFilePath(path); }}>
            <AgentSkills agent={agent} busy={busy}
              onBind={skillId => changeBinding('POST', skillId)}
              onUpdate={skillId => { void changeBinding('PUT', skillId); }}
              onRemove={skillId => changeBinding('DELETE', skillId)}
              onToggleBuiltIn={enabled => {
                void mutate(`${agentPath(id)}/cocell-skill`, 'PUT', {
                  coCellSkillEnabled: enabled, expectedRevision: agent.revision,
                }, bindingNotice);
              }} />
          </AgentOverview>)}
        </div>
      </div>
      </>}
    </div>
  </main>;
}

function AgentForm({ agent, mode, busy, onCancel, onSave }: {
  agent?: AgentProfile;
  mode: FormMode;
  busy: boolean;
  onCancel: () => void;
  onSave: (input: object, runtimeChanged: boolean) => void;
}) {
  const creating = mode === 'create';
  const engine = mode === 'codex' || mode === 'claude-code' ? mode : undefined;
  const [name, setName] = useState(creating ? '' : agent?.name ?? '');
  const [description, setDescription] = useState(creating ? '' : agent?.description ?? '');
  const [copy, setCopy] = useState(false);
  const [coCellSkillEnabled, setCoCellSkillEnabled] = useState(true);
  const [harnesses, setHarnesses] = useState(() => harnessDraft(creating ? undefined : agent?.harnesses));
  const runtime = harnessInput(harnesses);
  const runtimeChanged = Boolean(engine &&
    JSON.stringify(runtime[engine]) !== JSON.stringify(harnessInput(harnessDraft(agent?.harnesses))[engine]));
  const editedEngines: AgentKind[] = engine ? [engine] : creating ? ['codex', 'claude-code'] : [];
  const needsModel = editedEngines.some(kind => harnesses[kind].enabled && !runtime[kind]);
  const needsHarness = (creating || runtimeChanged) && !needsModel && !runtime.codex && !runtime['claude-code'];
  const label = creating ? '新建 Agent' : engine ? `编辑 ${harnessLabels[engine]}` : '编辑 Agent';

  return <form className="agent-panel agent-config-form" aria-label={label} onSubmit={event => {
    event.preventDefault();
    if (busy || needsHarness || needsModel) return;
    if (engine && runtimeChanged) {
      const other = engine === 'codex' ? 'claude-code' : 'codex';
      const saved = agent?.harnesses?.[other];
      if (saved) {
        const { hasCredential, ...input } = saved;
        runtime[other] = input;
      }
    }
    onSave({
      name, description,
      ...(creating ? { harnesses: runtime, coCellSkillEnabled, ...(copy ? { copyFrom: agent?.id } : {}) }
        : { expectedRevision: agent?.revision, ...(runtimeChanged ? { harnesses: runtime } : {}) }),
    }, runtimeChanged);
  }}>
    <h2>{label}</h2>
    {!engine && <>
      <label>Agent 名称
        <input value={name} required maxLength={100} disabled={busy} onChange={event => setName(event.target.value)} />
      </label>
      <label>说明
        <input value={description} maxLength={500} disabled={busy} onChange={event => setDescription(event.target.value)} />
      </label>
    </>}
    {creating && agent && <label className="agent-skill-option">
      <input type="checkbox" checked={copy} disabled={busy} onChange={event => {
        setCopy(event.target.checked);
        setCoCellSkillEnabled(event.target.checked ? agent.coCellSkillEnabled : true);
      }} />
      <span>复制「{agent.name}」的规则、文档与 Skill 绑定</span>
    </label>}
    {creating && <label className="agent-skill-option">
      <input type="checkbox" checked={coCellSkillEnabled} disabled={busy}
        onChange={event => setCoCellSkillEnabled(event.target.checked)} />
      <span>CoCell Skill</span>
    </label>}
    {(creating || engine) && <AgentHarnessFields draft={harnesses} engine={engine} disabled={busy}
      agentId={creating ? undefined : agent?.id} onChange={setHarnesses} />}
    {needsHarness && <p className="agent-note">请至少启用一个执行引擎。</p>}
    <div className="agent-actions">
      <button className="primary-button" disabled={busy || needsHarness || needsModel}>{busy ? '处理中…' : '保存'}</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </form>;
}

function AgentOverview({ agent, projects, busy, onEdit, onOpenFiles, children }: {
  agent: AgentProfile;
  projects: ProjectSummary[];
  busy: boolean;
  onEdit: (mode: FormMode) => void;
  onOpenFiles: (path?: string) => void;
  children: ReactNode;
}) {
  const base = `${agentPath(agent.id)}/files`;
  const [files, setFiles] = useState<SharedFile[]>();
  const [rules, setRules] = useState<string>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const metadata = files?.find(file => file.path === 'AGENTS.md');
  const docs = files?.filter(file => file.path.startsWith('docs/')) ?? [];

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    setError('');
    setRules(undefined);
    void (async () => {
      try {
        const listing = await api<{ files: SharedFile[] }>(base, { signal });
        if (controller.signal.aborted) return;
        setFiles(listing.files);
        if (listing.files.some(file => file.path === 'AGENTS.md' && file.editable)) {
          const loaded = await api<FileContent>(`${base}/content?path=AGENTS.md`, { signal });
          if (!controller.signal.aborted) setRules(loaded.content.trim());
        }
      } catch (reason) {
        if (!controller.signal.aborted) setError(signal.aborted ? '规则与文档读取超时。' : errorMessage(reason));
      }
    })();
    return () => controller.abort();
  }, [base, agent.revision, attempt]);

  const newDocument = <button className="secondary-button" disabled={busy} onClick={() => onOpenFiles()}>新建文档</button>;
  const rulesAction = files && !metadata ? '新建 AGENTS.md' : metadata?.editable === false ? '管理 AGENTS.md' : '编辑 AGENTS.md';

  return <section className="agent-panel agent-overview" aria-label="Agent 概览">
    <header>
      <div className="agent-section-heading">
        <h2>{agent.name}</h2>
        <button className="secondary-button" disabled={busy} onClick={() => onEdit('general')}>编辑 Agent</button>
      </div>
      {agent.description && <p className="agent-description">{agent.description}</p>}
    </header>
    <section aria-label="运行配置">
      <h3>运行配置</h3>
      <ul className="agent-runtime-list">
        {(['codex', 'claude-code'] as const).map(kind => {
          const config = agent.harnesses?.[kind];
          const label = harnessLabels[kind];
          return <li className="agent-content-row" key={kind}>
            <div>
              <h4>{label}</h4>
              <p className="agent-note">{config ? <>默认模型 <code>{config.model}</code></> : '未配置'}</p>
            </div>
            <button className="secondary-button" disabled={busy} onClick={() => onEdit(kind)}>编辑 {label}</button>
          </li>;
        })}
      </ul>
    </section>
    <section aria-label="AGENTS.md">
      <div className="agent-section-heading">
        <h3>AGENTS.md</h3>
        <div className="agent-actions">
          <button className="secondary-button" disabled={busy} onClick={() => onOpenFiles('AGENTS.md')}>{rulesAction}</button>
          {files && docs.length === 0 && newDocument}
        </div>
      </div>
      {error ? <div className="agent-actions">
        <p role="alert">{error}</p>
        <button className="secondary-button" onClick={() => {
          setError('');
          setFiles(undefined);
          setAttempt(previous => previous + 1);
        }}>重新读取文件</button>
      </div> : !files || (metadata?.editable && rules === undefined) ? <p className="agent-note">正在读取规则…</p>
        : !metadata ? <p className="agent-note">暂无 AGENTS.md</p>
        : !metadata.editable ? <p className="agent-note">此文件无法预览</p>
        : rules ? <pre className="agent-preview-text">
          {rules.slice(0, rulesPreviewLimit)}{rules.length > rulesPreviewLimit ? '…' : ''}
        </pre> : <p className="agent-note">尚未填写规则</p>}
    </section>
    {children}
    {docs.length > 0 && <section aria-label="参考文档">
      <div className="agent-section-heading">
        <h3>参考文档</h3>
        {newDocument}
      </div>
      <ul className="agent-doc-list">
        {docs.map(file => {
          const action = file.editable ? '编辑' : '管理';
          return <li className="agent-content-row" key={file.path}>
            <code>{file.path}</code>
            <button className="secondary-button" disabled={busy} aria-label={`${action} ${file.path}`}
              onClick={() => onOpenFiles(file.path)}>{action}</button>
          </li>;
        })}
      </ul>
    </section>}
    <section aria-label="使用项目">
      <h3>使用项目</h3>
      <p className="agent-note">{projects.filter(project => (project.agentProfileId ?? 'default') === agent.id)
        .map(project => project.name).join('、') || '暂无使用项目'}</p>
    </section>
  </section>;
}

import { useEffect, useRef, useState } from 'react';
import type { AgentModelDefaults, AgentModelDefaultsInput, AgentProfile } from '../../../protocol/agent-profile-types';
import type { AgentKind, ProjectSummary } from '../../../protocol/types';
import { projectDisplayName } from '../../../util/project-types';
import { Icon } from '../../components/Icon';
import { api, errorMessage } from '../../lib/api';
import AgentConnectionDialog from './AgentConnectionDialog';
import AgentSkills from './AgentSkills';

const engines = ['codex', 'claude-code'] as const;
const labels = { codex: 'Codex', 'claude-code': 'Claude Code' };
const claudeNotice = '使用运行时默认值的 Claude 会话会跟随更新。';
const agentPath = (agent: AgentProfile) => '/api/agents/' + encodeURIComponent(agent.id);

function ModelDialog({ agent, kind, affected, onClose, onSaved }: {
  agent: AgentProfile; kind: AgentKind; affected: ProjectSummary[];
  onClose: () => void; onSaved: (agent: AgentProfile) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [catalog, setCatalog] = useState<AgentModelDefaults>();
  const [choice, setChoice] = useState<string | null>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const url = agentPath(agent) + '/model-defaults';
  const entry = catalog?.engines[kind];
  const next = choice === null ? entry?.originalModel : choice;
  const changed = Boolean(entry && next && next !== entry.model);

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setCatalog(undefined); setError(''); setChoice(undefined);
    void api<AgentModelDefaults>(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) })
      .then(data => {
        if (controller.signal.aborted) return;
        if (!data.engines[kind]) setError('该引擎当前未启用。');
        else setCatalog(data);
      }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [url, kind, refresh]);

  async function save() {
    if (!catalog || choice === undefined || !changed || saving || error) return;
    setSaving(true);
    try {
      const input: AgentModelDefaultsInput = { model: choice, expectedRevision: catalog.revision };
      onSaved(await api<AgentProfile>(url + '/' + kind, {
        method: 'PUT', body: JSON.stringify(input), signal: AbortSignal.timeout(30_000),
      }));
    } catch (reason) { setError(errorMessage(reason)); setSaving(false); }
  }

  return <dialog className="agent-model-dialog" ref={ref} aria-labelledby="default-model-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <h2 id="default-model-title">更改 {labels[kind]} 默认模型</h2>
    {!error && !entry && <p role="status">正在读取可用模型…</p>}
    {entry && <>
      <label>新会话默认模型
        <select disabled={saving || !!error || !!entry.error || !entry.models.length} value={next ?? entry.model}
          onChange={event => setChoice(event.target.value)}>
          {!entry.models.includes(entry.model) && <option disabled value={entry.model}>{entry.model}（不可用）</option>}
          {choice === null && !entry.models.includes(entry.originalModel) &&
            <option disabled value={entry.originalModel}>{entry.originalModel}（不可用）</option>}
          {entry.models.map(model => <option key={model}>{model}</option>)}
        </select>
      </label>
      {entry.model !== entry.originalModel && <button className="agent-text-action" disabled={saving || !!error}
        onClick={() => setChoice(null)}>恢复原始偏好</button>}
      {changed && <div className="agent-diff"><code>− {entry.model}</code><code>+ {next}</code></div>}
      {choice === null && !entry.models.includes(entry.originalModel) && <p>原始偏好不在可用列表中，新建会话时可能需要手动选择模型。</p>}
    </>}
    <p>应用于跟随此 Agent 的集中运行项目的新会话。已明确选定模型的会话和固定版本不变。{kind === 'claude-code' && claudeNotice}</p>
    <p><strong>当前影响范围 · {affected.length} 个项目</strong><br />{affected.map(project => projectDisplayName(project)).join('、') || '暂无项目'}</p>
    {(error || entry?.error || entry && !entry.models.length) && <div className="agent-error" role="alert">
      {error || entry?.error || '暂无可用模型'} <button className="secondary-button" disabled={saving}
        onClick={() => setRefresh(value => value + 1)}>重新加载</button>
    </div>}
    <footer className="agent-actions">
      <button className="secondary-button" disabled={saving} onClick={onClose}>取消</button>
      <button className="primary-button" disabled={saving || !!error || !changed} onClick={() => void save()}>{saving ? '保存中…' : '确认保存'}</button>
    </footer>
  </dialog>;
}

function ProfileFiles({ agent }: { agent: AgentProfile }) {
  type FileEntry = { path: string; editable: boolean };
  const [files, setFiles] = useState<FileEntry[]>();
  const [selected, setSelected] = useState('');
  const [content, setContent] = useState<string>();
  const [error, setError] = useState('');
  const url = agentPath(agent) + '/files';
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void api<{ files: FileEntry[] }>(url, { signal }).then(result => {
      if (!controller.signal.aborted) setFiles(result.files);
    }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [url]);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void api<{ content: string }>(url + '/content?path=' + encodeURIComponent(selected), { signal }).then(result => {
      if (!controller.signal.aborted) setContent(result.content);
    }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [url, selected]);
  return <>
    <p className="agent-note">仅展示运行时可见的指令和文档。Skill 内容请在 Skill 管理中查看。</p>
    {error && <p className="agent-error" role="alert">{error}</p>}
    <section className="agent-panel agent-profile-files">
      {!files && !error && '读取文件中…'}
      {files?.length === 0 && '暂无指令或文档。'}
      {files?.map(file => <button key={file.path} aria-current={file.path === selected} disabled={!file.editable}
        onClick={() => { setSelected(file.path === selected ? '' : file.path); setContent(undefined); setError(''); }}>
        <Icon name="form" />{file.path}{!file.editable && '（无法预览）'}
      </button>)}
      {selected && !error && <pre>{content ?? '正在加载…'}</pre>}
    </section>
  </>;
}

export default function AgentDetails({ agent, projects, onSaved, onCopy, canCopy, busy, run }: {
  agent: AgentProfile; projects: ProjectSummary[]; onSaved: (profile: AgentProfile) => void; onCopy: () => void; canCopy: boolean;
  busy: boolean; run: (action: () => Promise<void>) => Promise<void>;
}) {
  const [tab, setTab] = useState('概览');
  const [editing, setEditing] = useState<AgentKind>();
  const [connection, setConnection] = useState<{ agent: AgentProfile; kind: AgentKind }>();
  const used = projects.filter(project => project.executionMode === 'sandbox' && !project.workspaceId && (project.agentProfileId ?? 'default') === agent.id);
  const affected = used.filter(project => project.centralRuntime);
  const enabled = !agent.release && agent.centralDefaultsEnabled;
  return <div className="agent-detail">
    <div className="agent-title">
      <span><Icon name={agent.release ? 'pin' : 'code'} size={28} /></span>
      <div><h1>{agent.name}</h1>{agent.description && <p className="agent-note">{agent.description}</p>}</div>
    </div>
    <nav className="agent-tabs">{['概览', 'Skill', '文件', '使用项目'].map(item => <button key={item} disabled={busy} aria-current={item === tab}
      onClick={() => setTab(item)}>{item}{item === '使用项目' && ' · ' + used.length}</button>)}</nav>
    {tab === '概览' && <>
      <div className="agent-section-heading">
        <h2>{agent.release ? '固定模型' : enabled ? '新会话默认模型' : '模型配置'}</h2>
        {enabled && <button className="agent-text-action" onClick={() => setTab('使用项目')}>{affected.length} 个项目跟随 <Icon name="chevron" size={14} /></button>}
      </div>
      <section className="agent-models">
        {engines.map(kind => {
          const channel = agent.harnesses?.[kind];
          const model = channel?.model;
          return <div className="agent-engine" key={kind}>
            <span><Icon name={kind === 'codex' ? 'terminal' : 'chat'} size={21} /></span>
            <strong>{labels[kind]}</strong>
            <code>{(enabled && agent.centralModelDefaults?.[kind]) || model || '未启用'}</code>
            {enabled && model && <button className="secondary-button" aria-label={'更改 ' + labels[kind] + ' 默认模型'}
              onClick={() => setEditing(kind)}>更改模型</button>}
            {channel?.endpoint && <div className="agent-connection">
              <div><span>Endpoint</span> <code>{channel.endpoint}</code>
                <p>{channel.hasCredential
                  ? `${kind === 'codex' || channel.authMode === 'bearer' ? 'Bearer' : 'x-api-key'} · API Key 已配置`
                  : 'API Key 未配置'}</p>
              </div>
              {!agent.release && <button className="secondary-button" aria-label={`编辑 ${labels[kind]} 连接`}
                onClick={() => setConnection({ agent, kind })}>编辑连接</button>}
            </div>}
          </div>;
        })}
      </section>
      {!engines.some(kind => agent.harnesses?.[kind]?.endpoint) && <p className="agent-note">此 Agent 没有可编辑的模型通道。未配置通道时可能沿用站点旧配置，请联系管理员核对。</p>}
      {enabled && <p className="agent-note">默认模型仅适用于集中运行项目。已明确选择模型的会话和固定版本不变。{claudeNotice}</p>}
      <h2>指令与技能</h2>
      <section className="agent-models">
        <button className="agent-instructions" onClick={() => setTab('文件')}><Icon name="form" />工作指令与文档 <Icon name="chevron" size={15} /></button>
        <button className="agent-skills" onClick={() => setTab('Skill')}><Icon name="bookmark" />Skill
          <span>{[...(agent.coCellSkillEnabled ? ['CoCell 内置'] : []), ...(agent.skills ?? []).map(skill => skill.name)].join('、') || '无绑定记录'}</span>
          <Icon name="chevron" size={15} /></button>
      </section>
    </>}
    {tab === 'Skill' && <AgentSkills agent={agent} projectCount={used.length} onSaved={onSaved} busy={busy} run={run} />}
    {tab === '文件' && <ProfileFiles agent={agent} />}
    {tab === '使用项目' && <>
      <p className="agent-note">按项目配置列出。发布新版本后，需要在项目管理中手动选择。</p>
      {used.length === 0 && <p>暂无项目使用此 Agent。</p>}
      {used.map(project => <div className="agent-use" key={project.id}>
        <Icon name="folder" />{projectDisplayName(project)}
        <span>{agent.release ? '固定版本' : project.centralRuntime ? '跟随默认' : '独立运行'}</span>
      </div>)}
    </>}
    {agent.release ? <div className="agent-foot">固定版本只读 · {agent.release.digest.slice(0, 19)}
      <a href={agentPath(agent) + '/release'} target="_blank" rel="noreferrer">查看 Release 清单</a>
    </div> : tab !== '使用项目' && <div className="agent-foot">
      <span>复制文件并沿用原模型通道，集中运行偏好不参与构建。</span>
      <button className="secondary-button" onClick={onCopy} disabled={!canCopy}>复制到草稿</button>
    </div>}
    {connection && <AgentConnectionDialog {...connection} label={labels[connection.kind]} projectCount={used.length}
      onClose={() => setConnection(undefined)} onSaved={updated => { setConnection(undefined); onSaved(updated); }} />}
    {editing && <ModelDialog agent={agent} kind={editing} affected={affected} onClose={() => setEditing(undefined)}
      onSaved={updated => { setEditing(undefined); onSaved(updated); }} />}
  </div>;
}

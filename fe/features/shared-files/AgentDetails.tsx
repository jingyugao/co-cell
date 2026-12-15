import { useEffect, useState } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { AgentKind } from '../../../protocol/types';
import { Icon } from '../../components/Icon';
import { api, errorMessage } from '../../lib/api';
import AgentConnectionDialog from './AgentConnectionDialog';
import AgentModelDialog from './AgentModelDialog';
import AgentSkills from './AgentSkills';

const engines = ['codex', 'claude-code'] as const;
const labels = { codex: 'Codex', 'claude-code': 'Claude Code' };
const agentPath = (agent: AgentProfile) => '/api/agents/' + encodeURIComponent(agent.id);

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

export default function AgentDetails({ agent, onSaved, onCopy, canCopy, busy, run }: {
  agent: AgentProfile; onSaved: (profile: AgentProfile) => void; onCopy: () => void; canCopy: boolean;
  busy: boolean; run: (action: () => Promise<void>) => Promise<void>;
}) {
  const [tab, setTab] = useState('概览');
  const [editing, setEditing] = useState<AgentKind>();
  const [connection, setConnection] = useState<{ agent: AgentProfile; kind: AgentKind }>();
  const enabled = !agent.release && agent.centralDefaultsEnabled;
  return <div className="agent-detail">
    <div className="agent-title">
      <span><Icon name={agent.release ? 'pin' : 'code'} size={28} /></span>
      <div><h1>{agent.name}</h1>{agent.description && <p className="agent-note">{agent.description}</p>}</div>
    </div>
    <nav className="agent-tabs">{['概览', 'Skill', '文件'].map(item => <button key={item} disabled={busy} aria-current={item === tab}
      onClick={() => setTab(item)}>{item}</button>)}</nav>
    {tab === '概览' && <>
      <h2>{agent.release ? '固定模型' : enabled ? '新会话默认模型' : '模型配置'}</h2>
      <section className="agent-models">
        {engines.map(kind => {
          const channel = agent.harnesses?.[kind];
          const model = channel?.model;
          return <div className="agent-engine" key={kind}>
            <span><Icon name={kind === 'codex' ? 'terminal' : 'chat'} size={21} /></span>
            <strong>{labels[kind]}</strong>
            <code>{(enabled && agent.centralModelDefaults?.[kind]) || model || '未启用'}</code>
            {!agent.release && channel?.endpoint && <button className="secondary-button" aria-label={'管理 ' + labels[kind] + ' 模型'}
              onClick={() => setEditing(kind)}>管理模型</button>}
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
      {enabled && <p className="agent-note">从上游列表勾选可用模型，再指定默认模型。</p>}
      <h2>指令与技能</h2>
      <section className="agent-models">
        <button className="agent-instructions" onClick={() => setTab('文件')}><Icon name="form" />工作指令与文档 <Icon name="chevron" size={15} /></button>
        <button className="agent-skills" onClick={() => setTab('Skill')}><Icon name="bookmark" />Skill
          <span>{[...(agent.coCellSkillEnabled ? ['CoCell 内置'] : []), ...(agent.skills ?? []).map(skill => skill.name)].join('、') || '无绑定记录'}</span>
          <Icon name="chevron" size={15} /></button>
      </section>
    </>}
    {tab === 'Skill' && <AgentSkills agent={agent} onSaved={onSaved} busy={busy} run={run} />}
    {tab === '文件' && <ProfileFiles agent={agent} />}
    {agent.release ? <div className="agent-foot">固定版本只读 · {agent.release.digest.slice(0, 19)}
      <a href={agentPath(agent) + '/release'} target="_blank" rel="noreferrer">查看 Release 清单</a>
    </div> : <div className="agent-foot">
      <span>复制文件并沿用原模型通道，集中运行偏好不参与构建。</span>
      <button className="secondary-button" onClick={onCopy} disabled={!canCopy}>复制到草稿</button>
    </div>}
    {connection && <AgentConnectionDialog {...connection} label={labels[connection.kind]}
      onClose={() => setConnection(undefined)} onSaved={updated => { setConnection(undefined); onSaved(updated); }} />}
    {editing && <AgentModelDialog agent={agent} kind={editing} label={labels[editing]} onClose={() => setEditing(undefined)}
      onSaved={updated => { setEditing(undefined); onSaved(updated); }} />}
  </div>;
}

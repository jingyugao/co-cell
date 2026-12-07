import { useEffect, useState } from 'react';
import type { AgentProfile, AgentSkill } from '../../../protocol/agent-profile-types';
import type { SkillDetail, SkillSource, SkillSummary } from '../../../protocol/skill-types';
import { api, ApiError, errorMessage } from '../../lib/api';

const sourceLabels: Record<SkillSource['kind'], string> = { local: '本地', github: 'GitHub', builtin: 'CoCell 内置' };
const catalogPath = '/api/skills';

type Props = {
  agent: AgentProfile;
  busy: boolean;
  onBind: (skillId: string) => Promise<boolean>;
  onUpdate: (skillId: string) => void;
  onRemove: (skillId: string) => Promise<boolean>;
  onToggleBuiltIn: (enabled: boolean) => void;
};

export default function AgentSkills({ agent, busy, onBind, onUpdate, onRemove, onToggleBuiltIn }: Props) {
  const [adding, setAdding] = useState(false);
  const [viewing, setViewing] = useState<string>();

  return <section aria-label="Skills">
    <div className="agent-section-heading">
      <h3>Skills</h3>
      {!adding && <button className="secondary-button" disabled={busy} onClick={() => setAdding(true)}>添加 Skill</button>}
    </div>
    {adding && <AddSkill bindings={agent.skills} busy={busy} onCancel={() => setAdding(false)} onBind={async id => {
      if (await onBind(id)) setAdding(false);
    }} />}
    <ul className="agent-skill-list">
      {agent.skills.map(skill => <li key={skill.skillId}>
        <div className="agent-content-row">
          <div>
            <h4>{skill.name}</h4>
            {skill.description && <p>{skill.description}</p>}
            <div className="agent-skill-meta">
              <span>{sourceLabels[skill.source.kind]}</span>
              <span>固定版本 <code title={skill.revision}>{skill.revision.slice(0, 8)}</code></span>
              {skill.updateAvailable && <>
                <span className="agent-update">有可用更新</span>
                <span>最新版本 <code title={skill.latestRevision}>{skill.latestRevision.slice(0, 8)}</code></span>
              </>}
            </div>
          </div>
          <div className="agent-actions">
            <button className="secondary-button" aria-expanded={viewing === skill.skillId} onClick={() =>
              setViewing(current => current === skill.skillId ? undefined : skill.skillId)}>查看固定版本</button>
            <a className="secondary-button" aria-disabled={busy || undefined}
              href={busy ? undefined : `#skills?skill=${encodeURIComponent(skill.skillId)}${skill.source.kind === 'local' ? '&edit=1' : ''}`}>
              {skill.source.kind === 'local' ? '编辑 Skill' : '查看库中详情'}
            </a>
            {skill.updateAvailable && <button className="secondary-button" disabled={busy}
              onClick={() => onUpdate(skill.skillId)}>更新到最新版本</button>}
            <button className="secondary-button" disabled={busy} onClick={async () => {
              if (window.confirm(`从此 Agent 移除「${skill.name}」？`) && await onRemove(skill.skillId)) {
                setViewing(current => current === skill.skillId ? undefined : current);
              }
            }}>移除</button>
          </div>
        </div>
        {viewing === skill.skillId && <PinnedSkill key={skill.revision} skill={skill} onClose={() => setViewing(undefined)} />}
      </li>)}
      <li className="agent-content-row">
        <div>
          <h4>CoCell Skill</h4>
          <p className="agent-note">内置 · {agent.coCellSkillEnabled ? '已启用' : '已禁用'}</p>
        </div>
        <button className="secondary-button" disabled={busy} onClick={() => onToggleBuiltIn(!agent.coCellSkillEnabled)}>
          {agent.coCellSkillEnabled ? '禁用 CoCell Skill' : '启用 CoCell Skill'}
        </button>
      </li>
    </ul>
  </section>;
}

function useSkillRead<T>(path: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void api<T>(path, { signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(signal.aborted ? new Error('读取超时，请重试。')
        : reason instanceof Error ? reason : new Error(errorMessage(reason)));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [path, attempt]);
  return { data, error, loading, retry: () => {
    setLoading(true);
    setError(undefined);
    setAttempt(previous => previous + 1);
  } };
}

function AddSkill({ bindings, busy, onBind, onCancel }: {
  bindings: AgentSkill[];
  busy: boolean;
  onBind: (id: string) => void;
  onCancel: () => void;
}) {
  const catalog = useSkillRead<SkillSummary[]>(catalogPath);
  const [selected, setSelected] = useState('');
  const bound = new Set(bindings.map(skill => skill.skillId));
  const available = catalog.data?.filter(skill => skill.source.kind !== 'builtin' && !bound.has(skill.id)) ?? [];

  return <form className="agent-skill-picker" aria-label="添加 Skill" onSubmit={event => {
    event.preventDefault();
    if (!busy && available.some(skill => skill.id === selected)) onBind(selected);
  }}>
    {catalog.loading ? <p className="agent-note" role="status">正在读取 Skill 库…</p>
      : catalog.error ? <div className="agent-actions">
        <p role="alert">{catalog.error.message}</p>
        <button type="button" className="secondary-button" onClick={catalog.retry}>重试</button>
      </div> : available.length ? <label>选择 Skill
        <select value={selected} disabled={busy} required onChange={event => setSelected(event.target.value)}>
          <option value="">请选择</option>
          {available.map(skill => <option key={skill.id} value={skill.id}>{skill.name}</option>)}
        </select>
      </label> : <p className="agent-note">Skill 库中没有可添加的 Skill。</p>}
    <div className="agent-actions">
      <button className="primary-button" disabled={busy || !available.some(skill => skill.id === selected)}>绑定</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </form>;
}

function PinnedSkill({ skill, onClose }: { skill: AgentSkill; onClose: () => void }) {
  const base = `${catalogPath}/${encodeURIComponent(skill.skillId)}`;
  const revision = skill.revision;
  const detail = useSkillRead<SkillDetail>(`${base}?${new URLSearchParams({ revision })}`);
  const [selected, setSelected] = useState<string>();
  const files = detail.data?.files ?? [];
  const path = selected ?? files.find(file => file.path === 'SKILL.md')?.path ?? files[0]?.path;
  return <section className="agent-skill-preview" aria-label="Skill 固定版本">
    <div className="agent-section-heading">
      <h4>{skill.name} · <code title={revision}>{revision.slice(0, 8)}</code></h4>
      <button className="secondary-button" onClick={onClose}>关闭</button>
    </div>
    {detail.loading ? <p role="status">正在读取固定版本…</p>
      : detail.error ? <div className="agent-actions">
        <p role="alert">{detail.error.message}</p>
        <button className="secondary-button" onClick={detail.retry}>重试</button>
      </div> : path ? <>
        <label>Skill 文件
          <select value={path} onChange={event => setSelected(event.target.value)}>
            {files.map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
          </select>
        </label>
        <PinnedFile key={path} url={`${base}/files/content?${new URLSearchParams({ revision, path })}`} />
      </> : <p className="agent-note">此版本没有文件。</p>}
  </section>;
}

function PinnedFile({ url }: { url: string }) {
  const file = useSkillRead<{ content: string }>(url);
  if (file.loading) return <p role="status">正在读取文件…</p>;
  if (file.error instanceof ApiError && file.error.status === 415) return <p className="agent-note">{file.error.message}</p>;
  if (file.error) return <div className="agent-actions">
    <p role="alert">{file.error.message}</p>
    <button className="secondary-button" onClick={file.retry}>重试文件</button>
  </div>;
  return file.data?.content ? <pre className="agent-preview-text">{file.data.content}</pre> : <p className="agent-note">空文件</p>;
}

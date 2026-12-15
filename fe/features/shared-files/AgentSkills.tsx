import { useEffect, useState } from 'react';
import type { AgentProfile, AgentSkill } from '../../../protocol/agent-profile-types';
import type { SkillSource, SkillSummary } from '../../../protocol/skill-types';
import { api, errorMessage } from '../../lib/api';
import './AgentSkills.css';

const short = (revision: string) => revision.slice(0, 8);

function sourceLabel(source: SkillSource) {
  if (source.kind === 'github') return 'GitHub · ' + source.repository.replace(/^https:\/\/github\.com\//, '');
  return source.kind === 'builtin' ? 'CoCell 内置' : '本地';
}

export default function AgentSkills({ agent, projectCount, onSaved, busy, run }: {
  agent: AgentProfile; projectCount: number; onSaved: (profile: AgentProfile) => void;
  busy: boolean; run: (action: () => Promise<void>) => Promise<void>;
}) {
  const [library, setLibrary] = useState<SkillSummary[]>();
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const builtin = agent.coCellSkillEnabled;

  useEffect(() => {
    if (agent.release) return;
    const controller = new AbortController();
    setLoadError('');
    void api<SkillSummary[]>('/api/skills', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
    }).then(items => {
      if (!controller.signal.aborted) setLibrary(items.filter(item => item.source.kind !== 'builtin'));
    }, reason => { if (!controller.signal.aborted) setLoadError(errorMessage(reason)); });
    return () => controller.abort();
  }, [agent.release, refresh]);

  if (agent.release) return <>
    <h2>CoCell 内置 · {builtin ? '已启用' : '已停用'}</h2>
    <p className="agent-note">固定版本的自定义 Skill 随构建发布。请查看 Release 清单，修改需构建新版本。</p>
  </>;

  const sessionNotice = `此 Agent 关联 ${projectCount} 个项目。集中运行项目请新建会话，旧会话可能因技能版本变化而无法继续发送消息。`;
  const bound = new Set(agent.skills.map(skill => skill.skillId));
  const available = library?.filter(item => !bound.has(item.id));
  const base = '/api/agents/' + encodeURIComponent(agent.id);

  async function save(message: string, path: string, method: string, changes: object = {}) {
    if (busy || !window.confirm(`确定为「${agent.name}」${message}？\n${sessionNotice}`)) return;
    await run(async () => {
      try {
        const saved = await api<AgentProfile>(base + path, {
          method, body: JSON.stringify({ expectedRevision: agent.revision, ...changes }), signal: AbortSignal.timeout(30_000),
        });
        onSaved(saved);
      } catch (reason) {
        throw new Error(`「${agent.name}」${message}失败。${errorMessage(reason)} 请刷新页面确认当前绑定后再操作。`);
      }
    });
  }

  function row(item: AgentSkill | SkillSummary) {
    const { name, revision, source } = item;
    const enabled = 'skillId' in item;
    const id = enabled ? item.skillId : item.id;
    const next = enabled ? (item.updateAvailable ? item.latestRevision : undefined) : revision;
    const action = enabled ? '更新' : '启用';
    return <div className="agent-skill-row" key={id}>
      <div>
        <a href={busy ? undefined : '#skills?skill=' + encodeURIComponent(id)} title="在 Skill 管理中查看库中版本">{name}</a>
        <small>{sourceLabel(source)} · <code title={revision}>{short(revision)}</code></small>
      </div>
      <div className="agent-actions">
        {next && <button className="secondary-button" disabled={busy} aria-label={action + ' ' + name}
          onClick={() => void save(`${action} ${name}（版本 ${short(next)}）`, '/skill-bindings', 'POST', { skillId: id, revision: next })}>
          {enabled ? '更新至 ' + short(next) : '启用'}
        </button>}
        {enabled && <button className="secondary-button" disabled={busy} aria-label={'停用 ' + name}
          onClick={() => void save('停用 ' + name + ' 并解除绑定', '/skill-bindings/' + encodeURIComponent(id), 'DELETE')}>停用</button>}
      </div>
    </div>;
  }

  return <>
    <div className="agent-section-heading">
      <h2>CoCell 内置 · {builtin ? '已启用' : '已停用'}</h2>
      <button className="secondary-button" disabled={busy}
        onClick={() => void save((builtin ? '停用' : '启用') + ' CoCell 内置 Skill', '/cocell-skill', 'PUT', { coCellSkillEnabled: !builtin })}>
        {builtin ? '停用' : '启用'}内置 Skill
      </button>
    </div>
    <p className="agent-note">{sessionNotice}</p>
    <div className="agent-section-heading">
      <h2>自定义 Skill · 已启用 {bound.size}</h2>
      <a className="agent-text-action" href={busy ? undefined : '#skills'}>管理技能库</a>
    </div>
    <p className="agent-note">停用只解除当前 Agent 的绑定，技能库会保留。再次启用时绑定下方显示的库中版本。</p>
    {busy && <p role="status">正在保存…</p>}
    {bound.size > 0 && <section className="agent-models" aria-label="已启用的自定义 Skill">
      {agent.skills.map(row)}
    </section>}
    <h2>可启用的 Skill</h2>
    {loadError ? <p className="agent-error" role="alert">{loadError} <button className="secondary-button"
      onClick={() => setRefresh(value => value + 1)}>重新加载技能库</button></p>
      : !available ? <p role="status">正在读取技能库…</p>
      : available.length === 0 ? <p className="agent-note">库中暂无其他自定义 Skill。</p>
      : <section className="agent-models" aria-label="可启用的 Skill">
        {available.map(row)}
      </section>}
  </>;
}

import { useCallback, useEffect, useState } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { ProjectSummary } from '../../../protocol/types';
import { api, errorMessage } from '../../lib/api';
import AgentBuilder from './AgentBuilder';

export default function AgentManagement({ onMenu, onDirtyChange, projects }: {
  onMenu: () => void;
  onDirtyChange: (dirty: boolean) => void;
  projects: ProjectSummary[];
}) {
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [error, setError] = useState('');
  const refreshAgents = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api<AgentProfile[]>('/api/agents', { signal: signal ?? AbortSignal.timeout(20_000) });
      if (!signal?.aborted) { setAgents(next); setError(''); }
    } catch (reason) {
      if (!signal?.aborted) setError(errorMessage(reason));
    }
  }, []);
  const onReleased = useCallback(() => { void refreshAgents(); }, [refreshAgents]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshAgents(AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]));
    return () => controller.abort();
  }, [refreshAgents]);

  return <main className="main-pane">
    <header className="topbar">
      <button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}>☰</button>
      <div className="breadcrumbs"><span>系统管理</span><span>/</span><strong>Agent 管理</strong></div>
    </header>
    <div className="agent-management-scroll">
      <div className="agent-management">
        <h1>Agent 管理</h1>
        {error && <p className="agent-error" role="alert">{error}</p>}
        <AgentBuilder onDirtyChange={onDirtyChange} onReleased={onReleased} legacyProfiles={agents.filter(agent => !agent.release)} />
        <section className="agent-panel" aria-label="项目可用 Agent">
          <h2>项目可用 Agent</h2>
          <ul className="agent-releases">{agents.map(agent => {
            const usedBy = projects.filter(project => (project.agentProfileId ?? 'default') === agent.id).map(project => project.name);
            return <li key={agent.id}>
              <strong>{agent.name}</strong>
              {agent.release && <a href={`/api/agents/${encodeURIComponent(agent.id)}/release`} target="_blank" rel="noreferrer">查看 Release 清单</a>}
              {usedBy.length > 0 && <span className="agent-note">使用项目 {usedBy.join('、')}</span>}
            </li>;
          })}</ul>
        </section>
      </div>
    </div>
  </main>;
}

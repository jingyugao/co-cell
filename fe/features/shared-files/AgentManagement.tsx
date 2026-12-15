import { useCallback, useEffect, useState } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { ProjectSummary } from '../../../protocol/types';
import { api, errorMessage } from '../../lib/api';
import AgentBuilder from './AgentBuilder';

export default function AgentManagement({ onMenu, onDirtyChange, projects, onDefaultsSaved }: {
  onMenu: () => void;
  onDefaultsSaved?: () => void;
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
        {error && <p className="agent-error" role="alert">{error}</p>}
        <AgentBuilder onDirtyChange={onDirtyChange} onReleased={onReleased} projects={projects} agents={agents}
          onSaved={updated => {
            // Channel and Skill mutations return the profile without the list's runtime capability.
            setAgents(current => current.map(agent => agent.id === updated.id
              ? { ...updated, centralDefaultsEnabled: updated.centralDefaultsEnabled ?? agent.centralDefaultsEnabled } : agent));
            onDefaultsSaved?.();
          }} />
      </div>
    </div>
  </main>;
}

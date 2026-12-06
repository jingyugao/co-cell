import { useEffect, useRef, useState } from 'react';
import type { AgentHarnessConfig, AgentHarnesses, AgentHarnessInput } from '../../../protocol/agent-profile-types';
import type { AgentKind } from '../../../protocol/types';
import { api } from '../../lib/api';

export const harnessLabels = { codex: 'Codex', 'claude-code': 'Claude Code' };
const kinds = ['codex', 'claude-code'] as const;
type Fields = AgentHarnessInput & { enabled: boolean; hasCredential: boolean };
export type HarnessDraft = Record<AgentKind, Fields>;

export function harnessDraft(saved?: AgentHarnesses<AgentHarnessConfig>): HarnessDraft {
  const field = (kind: AgentKind): Fields => ({
    enabled: Boolean(saved?.[kind]), endpoint: '', model: '', hasCredential: false, ...saved?.[kind],
    ...(kind === 'claude-code' ? { authMode: saved?.[kind]?.authMode ?? 'api-key' } : {}),
  });
  return { codex: field('codex'), 'claude-code': field('claude-code') };
}

export function harnessInput(draft: HarnessDraft): AgentHarnesses<AgentHarnessInput> {
  const input: AgentHarnesses<AgentHarnessInput> = {};
  for (const kind of kinds) {
    const { enabled, endpoint, model, models, credential, authMode } = draft[kind];
    if (enabled) input[kind] = { endpoint: endpoint.trim(), model: model.trim(),
      ...(models ? { models } : {}),
      ...(authMode ? { authMode } : {}), ...(credential === null || credential?.trim() ? { credential } : {}) };
  }
  return input;
}

function AgentModelFields({ kind, fields, agentId, onChange }: {
  kind: AgentKind;
  fields: Fields;
  agentId?: string;
  onChange: (patch: Partial<Fields>) => void;
}) {
  const { endpoint, credential, authMode, model } = fields;
  const label = harnessLabels[kind];
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [manual, setManual] = useState('');
  const request = useRef<AbortController>(null);
  const selected = fields.models ?? (model ? [model] : []);
  const candidates = [...new Set([...selected, ...(discovered ?? [])])];
  const visible = candidates.filter(name => name.toLowerCase().includes(filter.trim().toLowerCase()));
  useEffect(() => {
    setDiscovered(null);
    setPending(false);
    setError('');
    setFilter('');
    return () => request.current?.abort();
  }, [agentId, endpoint, credential, authMode]);

  async function discover() {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setError('');
    setPending(true);
    try {
      const result = await api<{ models: string[] }>('/api/agents/discover-claude-models', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ agentId, endpoint, authMode, credential }),
      });
      if (!controller.signal.aborted) setDiscovered(result.models);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '获取模型失败');
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function selectModels(models: string[]) {
    onChange({ models, model: models.includes(model) ? model : models[0] ?? '' });
  }
  function addModel() {
    const name = manual.trim();
    if (!name || selected.includes(name)) return;
    selectModels([...selected, name]);
    setManual('');
  }

  return <div className="agent-models">
    <label>{label} 默认模型
      {fields.models ? <select aria-label={`${label} 默认模型`} required value={model} onChange={event => onChange({ model: event.target.value })}>
        {!selected.length && <option value="">请选择支持的模型</option>}
        {selected.map(name => <option key={name} value={name}>{name}</option>)}
      </select> : <input required maxLength={200} value={model} onChange={event => onChange({ model: event.target.value })} />}
    </label>
    <div className="agent-models-actions">
      <strong>支持的模型</strong>
      {kind === 'claude-code' && <button type="button" className="secondary-button" disabled={pending || !endpoint.trim()} onClick={() => void discover()}>
        {pending ? '获取中…' : '获取渠道候选'}
      </button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {discovered && <small role="status">渠道返回 {discovered.length} 个模型，已选择 {selected.length} 个</small>}
    {candidates.length > 5 && <input aria-label={`筛选 ${label} 模型`} value={filter} onChange={event => setFilter(event.target.value)} placeholder="筛选模型…" />}
    {visible.length > 0 && <div className="agent-models-list">
      {visible.map(name => <label key={name} className="agent-skill-option">
        <input type="checkbox" checked={selected.includes(name)} disabled={name.length > 200} onChange={event =>
          selectModels(event.target.checked ? [...selected, name] : selected.filter(item => item !== name))} />
        <span>{name}</span>
      </label>)}
    </div>}
    <div className="agent-models-actions">
      <input aria-label={`手动添加 ${label} 模型`} placeholder="手动输入模型 ID" maxLength={200} value={manual}
        onChange={event => setManual(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addModel(); }
        }} />
      <button type="button" className="secondary-button" disabled={!manual.trim() || selected.includes(manual.trim())} onClick={addModel}>添加模型</button>
    </div>
  </div>;
}

export default function AgentHarnessFields({ draft, disabled, agentId, onChange }: {
  draft: HarnessDraft;
  disabled: boolean;
  agentId?: string;
  onChange: (value: HarnessDraft) => void;
}) {
  return <div className="agent-harnesses">
    {kinds.map(kind => {
      const fields = draft[kind];
      const update = (patch: Partial<Fields>) => onChange({ ...draft, [kind]: { ...fields, ...patch } });
      return <fieldset className="agent-harness-fields" key={kind} disabled={disabled}>
        <legend>{harnessLabels[kind]}</legend>
        <label className="agent-skill-option">
          <input type="checkbox" checked={fields.enabled} onChange={event => update({ enabled: event.target.checked })} />
          启用 {harnessLabels[kind]}
        </label>
        {fields.enabled && <>
          <label>{harnessLabels[kind]} Endpoint
            <input type="url" required maxLength={2048} value={fields.endpoint}
              placeholder={kind === 'codex' ? 'https://gateway.example/v1' : 'https://gateway.example'}
              onChange={event => update({ endpoint: event.target.value })} />
          </label>
          {kind === 'claude-code' && <label>Claude Code 认证方式
            <select value={fields.authMode} onChange={event => update({ authMode: event.target.value as Fields['authMode'] })}>
              <option value="api-key">API Key（x-api-key）</option>
              <option value="bearer">Bearer Token</option>
            </select>
          </label>}
          <label>{harnessLabels[kind]} 凭据
            <input type="password" autoComplete="new-password" maxLength={4096} disabled={fields.credential === null}
              value={fields.credential ?? ''} placeholder={fields.hasCredential ? '同源留空保留，换来源需输入新凭据或清除' : '端点允许匿名访问时可留空'}
              onChange={event => update({ credential: event.target.value })} />
          </label>
          {fields.hasCredential && <label className="agent-skill-option">
            <input type="checkbox" checked={fields.credential === null}
              onChange={event => update({ credential: event.target.checked ? null : '' })} />
            清除已保存的 {harnessLabels[kind]} 凭据
          </label>}
          <AgentModelFields kind={kind} fields={fields} agentId={agentId} onChange={update} />
        </>}
      </fieldset>;
    })}
  </div>;
}

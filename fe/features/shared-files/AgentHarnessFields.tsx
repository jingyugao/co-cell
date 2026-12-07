import { useEffect, useId, useRef, useState } from 'react';
import type {
  AgentHarnessConfig, AgentHarnesses, AgentHarnessInput, AgentModelDiscoveryRequest, AgentModelDiscoveryResponse,
} from '../../../protocol/agent-profile-types';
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

function enabledModels({ models, model }: Fields) {
  return [...new Set((models ?? [model]).map(name => name.trim()).filter(Boolean))];
}

function defaultModel(model: string, models: string[]) {
  const name = model.trim();
  return models.includes(name) ? name : models[0] ?? '';
}

export function harnessInput(draft: HarnessDraft): AgentHarnesses<AgentHarnessInput> {
  const input: AgentHarnesses<AgentHarnessInput> = {};
  for (const kind of kinds) {
    const fields = draft[kind];
    const { enabled, endpoint, credential, authMode } = fields;
    if (!enabled) continue;
    const models = enabledModels(fields);
    const model = defaultModel(fields.model, models);
    if (!model) continue;
    input[kind] = { endpoint: endpoint.trim(), model, models: models.sort(),
      ...(kind === 'claude-code' && authMode ? { authMode } : {}),
      ...(credential === null || credential?.trim() ? { credential } : {}) };
  }
  return input;
}

function AgentModelFields({ kind, fields, agentId, onChange }: {
  kind: AgentKind;
  fields: Fields;
  agentId?: string;
  onChange: (patch: Partial<Fields>) => void;
}) {
  const { endpoint, credential, authMode } = fields;
  const label = harnessLabels[kind];
  const radioName = useId();
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [manual, setManual] = useState('');
  const [knownModels, setKnownModels] = useState(() => enabledModels(fields));
  const request = useRef<AbortController>(null);
  const selected = enabledModels(fields);
  const model = defaultModel(fields.model, selected);
  const selectedSet = new Set(selected);
  const returned = new Set(discovered);
  const candidates = [...new Set([...knownModels, ...returned])];
  const query = filter.trim().toLowerCase();
  const visible = candidates.filter(name => name.toLowerCase().includes(query));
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
      const connection: AgentModelDiscoveryRequest = {
        kind, agentId, endpoint, authMode: kind === 'claude-code' ? authMode : undefined, credential,
      };
      const result = await api<AgentModelDiscoveryResponse>('/api/agents/discover-models', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify(connection),
      });
      if (!controller.signal.aborted) setDiscovered(result.models);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '获取模型失败');
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function selectModels(models: string[]) {
    onChange({ models, model: defaultModel(model, models) });
  }
  function enableModel(name: string) {
    if (!knownModels.includes(name)) setKnownModels([...knownModels, name]);
    selectModels([...selected, name]);
  }
  const manualName = manual.trim();
  const canAdd = Boolean(manualName) && !selectedSet.has(manualName);
  function addModel() {
    if (!canAdd) return;
    enableModel(manualName);
    setManual('');
  }

  return <div className="agent-models">
    <div className="agent-models-actions">
      <strong>支持的模型</strong>
      <button type="button" className="secondary-button" disabled={pending || !endpoint.trim()} onClick={() => void discover()}>
        {pending ? '获取中…' : '获取全部模型'}
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
    <small role="status">{discovered && `渠道返回 ${discovered.length} 个模型，`}已启用 {selected.length} 个</small>
    {selected.length === 0 && <p className="agent-note">请至少启用一个模型。</p>}
    {(candidates.length > 0 || filter) && <input aria-label={`筛选 ${label} 模型`} value={filter}
      onChange={event => setFilter(event.target.value)} placeholder="筛选模型…" />}
    {visible.length > 0 && <ul className="agent-models-list" aria-label={`${label} 模型`}>
      {visible.map(name => {
        const checked = selectedSet.has(name);
        return <li key={name} className="agent-model-row">
          <label>
            <input type="checkbox" aria-label={name} checked={checked} disabled={!checked && name.length > 200}
              onChange={event => {
                if (event.target.checked) enableModel(name);
                else selectModels(knownModels.filter(item => item !== name && selectedSet.has(item)));
              }} />
            <span>{name}{discovered && !returned.has(name) && <small>当前渠道未返回</small>}</span>
          </label>
          <label>
            <input type="radio" name={radioName} aria-label={`设为默认模型：${name}`} checked={name === model} disabled={!checked}
              onChange={() => onChange({ model: name })} />
            默认
          </label>
        </li>;
      })}
    </ul>}
    <div className="agent-models-actions">
      <input aria-label={`手动添加 ${label} 模型`} placeholder="手动输入模型 ID" maxLength={200} value={manual}
        onChange={event => setManual(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addModel(); }
        }} />
      <button type="button" className="secondary-button" disabled={!canAdd} onClick={addModel}>添加模型</button>
    </div>
  </div>;
}

export default function AgentHarnessFields({ draft, disabled, agentId, engine, onChange }: {
  draft: HarnessDraft;
  disabled: boolean;
  agentId?: string;
  engine?: AgentKind;
  onChange: (value: HarnessDraft) => void;
}) {
  return <div className={engine ? 'agent-harnesses agent-harnesses-scoped' : 'agent-harnesses'}>
    {(engine ? [engine] : kinds).map(kind => {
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

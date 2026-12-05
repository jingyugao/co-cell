import type { AgentHarnessConfig, AgentHarnesses, AgentHarnessInput } from '../../../protocol/agent-profile-types';
import type { AgentKind } from '../../../protocol/types';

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
    const { enabled, endpoint, model, credential, authMode } = draft[kind];
    if (enabled) input[kind] = { endpoint: endpoint.trim(), model: model.trim(),
      ...(authMode ? { authMode } : {}), ...(credential === null || credential?.trim() ? { credential } : {}) };
  }
  return input;
}

export default function AgentHarnessFields({ draft, disabled, onChange }: {
  draft: HarnessDraft;
  disabled: boolean;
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
          <label>{harnessLabels[kind]} 默认模型
            <input required maxLength={200} value={fields.model} onChange={event => update({ model: event.target.value })} />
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
        </>}
      </fieldset>;
    })}
  </div>;
}

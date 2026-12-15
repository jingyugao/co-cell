import { useEffect, useRef, useState } from 'react';
import type { AgentHarnesses, AgentHarnessInput, AgentProfile } from '../../../protocol/agent-profile-types';
import type { AgentKind } from '../../../protocol/types';
import { api, ApiError } from '../../lib/api';

function validEndpoint(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    !url.href.includes('?') && !url.href.includes('#');
}

export default function AgentConnectionDialog({ agent, kind, label, projectCount, onClose, onSaved }: {
  agent: AgentProfile; kind: AgentKind; label: string; projectCount: number;
  onClose: () => void; onSaved: (agent: AgentProfile) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const original = agent.harnesses![kind]!;
  const [address, setAddress] = useState(original.endpoint);
  const [authMode, setAuthMode] = useState(original.authMode ?? 'api-key');
  const [key, setKey] = useState('');
  const [clear, setClear] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const endpoint = address.trim();
  const changed = endpoint !== original.endpoint || authMode !== (original.authMode ?? 'api-key');
  const needsKey = changed && original.hasCredential && !clear && !key.trim();
  const canSave = !saving && !needsKey && validEndpoint(endpoint) && (changed || clear || !!key.trim());

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  function resetCredential() {
    setKey('');
    setClear(false);
  }

  async function save() {
    if (!canSave || agent.release) return;
    setSaving(true);
    setError('');
    // Name and description are required on PATCH but aren't part of the asset revision.
    let latest: AgentProfile | undefined;
    try {
      const profiles = await api<AgentProfile[]>('/api/agents', { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
      latest = profiles.find(item => item.id === agent.id);
    } catch {
      setError('无法核对当前 Agent，未提交修改。请稍后重试。');
      setSaving(false);
      return;
    }
    if (!latest || latest.release || latest.revision !== agent.revision) {
      setError('Agent 配置已变化，未提交修改。请刷新页面后重试。');
      resetCredential();
      setSaving(false);
      return;
    }
    // PATCH replaces all engines. Keep original model lists, not central session preferences.
    const harnesses: AgentHarnesses<AgentHarnessInput> = {};
    for (const engine of ['codex', 'claude-code'] as const) {
      const current = agent.harnesses?.[engine];
      if (!current) continue;
      const channel: AgentHarnessInput = { endpoint: current.endpoint, model: current.model, models: current.models };
      if (engine === 'claude-code') channel.authMode = current.authMode;
      if (engine === kind) {
        channel.endpoint = endpoint;
        if (engine === 'claude-code') channel.authMode = authMode;
        channel.credential = clear ? null : key.trim() || (changed ? null : undefined);
      }
      harnesses[engine] = channel;
    }
    try {
      const result = await api<AgentProfile>('/api/agents/' + encodeURIComponent(agent.id), {
        method: 'PATCH', signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ name: latest.name, description: latest.description, expectedRevision: agent.revision, harnesses }),
      });
      onSaved(result);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status === 409
        ? 'Agent 配置已变化，请刷新页面并核对最新配置。'
        : '未能确认保存结果，请刷新页面核对连接配置。');
      resetCredential();
      setSaving(false);
    }
  }

  return <dialog className="agent-model-dialog agent-connection-dialog" ref={ref} aria-labelledby="agent-connection-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <h2 id="agent-connection-title">编辑 {label} 连接</h2>
    <label>API Endpoint
      <input type="url" required spellCheck={false} autoComplete="off" disabled={saving} maxLength={2048} value={address}
        onChange={event => { setAddress(event.target.value); resetCredential(); }} />
    </label>
    {!validEndpoint(endpoint) && <p role="alert">请填写不含凭据、查询参数或片段的 HTTP(S) 地址。</p>}
    {kind === 'claude-code' && <label>认证方式
      <select disabled={saving} value={authMode} onChange={event => {
        setAuthMode(event.target.value === 'bearer' ? 'bearer' : 'api-key'); resetCredential();
      }}>
        <option value="api-key">API Key（x-api-key）</option><option value="bearer">Bearer Token</option>
      </select>
    </label>}
    <label>API Key · {original.hasCredential ? '已配置' : '未配置'}
      <input type="password" disabled={saving || clear} autoComplete="new-password" maxLength={4096} value={key}
        placeholder={clear ? '保存后清除' : !original.hasCredential ? '可选' : changed ? '输入新密钥' : '留空保留现有密钥'}
        onChange={event => setKey(event.target.value)} />
    </label>
    {original.hasCredential && <label className="agent-clear-key">
      <input type="checkbox" disabled={saving} checked={clear} onChange={event => { setClear(event.target.checked); setKey(''); }} />
      清除已保存的密钥
    </label>}
    {needsKey && <p role="status">地址或认证方式已更改，请输入新密钥或明确清除原密钥。</p>}
    <p>保留原模型列表，不自动测试连接。当前有 {projectCount} 个项目选用此 Agent。保存后，已有集中运行会话可能需要新建会话才能继续。</p>
    {error && <p className="agent-error" role="alert">{error}</p>}
    <footer className="agent-actions">
      <button className="secondary-button" disabled={saving} onClick={onClose}>取消</button>
      <button className="primary-button" disabled={!canSave} onClick={() => void save()}>{saving ? '保存中…' : '保存连接'}</button>
    </footer>
  </dialog>;
}

import { useEffect, useRef, useState } from 'react';
import type { AgentModelCatalog, AgentModelCatalogInput, AgentProfile } from '../../../protocol/agent-profile-types';
import type { AgentKind } from '../../../protocol/types';
import { api, errorMessage } from '../../lib/api';

export default function AgentModelDialog({ agent, kind, label, onClose, onSaved }: {
  agent: AgentProfile; kind: AgentKind; label: string;
  onClose: () => void; onSaved: (agent: AgentProfile) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [catalog, setCatalog] = useState<AgentModelCatalog>();
  const [enabled, setEnabled] = useState(new Set<string>());
  const [model, setModel] = useState('');
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const url = '/api/agents/' + encodeURIComponent(agent.id) + '/models/' + kind;

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setCatalog(undefined); setError(''); setQuery('');
    void api<AgentModelCatalog>(url, { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) })
      .then(data => {
        if (controller.signal.aborted) return;
        setCatalog(data);
        setEnabled(new Set(data.enabled));
        setModel(data.model);
      }, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [url, refresh]);

  const upstream = new Set(catalog?.models);
  const compatible = new Set(catalog?.compatible ?? catalog?.models);
  const names = catalog ? [...new Set([...catalog.enabled, catalog.model, ...catalog.models])].filter(Boolean) : [];
  const filter = query.trim().toLowerCase();
  const visible = names.filter(name => name.toLowerCase().includes(filter));
  function unavailable(name: string) {
    if (!upstream.has(name)) return '上游未返回';
    if (!compatible.has(name)) return 'Codex 暂不支持';
    if (name.length > 200) return '名称过长';
    if (/[\u0000-\u001f\u007f]/.test(name)) return '名称无效';
    return '';
  }
  const dirty = catalog && (catalog.model !== model || catalog.enabled.length !== enabled.size ||
    catalog.enabled.some(name => !enabled.has(name)));
  const invalid = !upstream.size ? '上游未返回模型，已保存的配置不变。'
    : !compatible.size ? 'Codex 暂不支持上游返回的模型。'
    : [...enabled].some(unavailable) ? '请取消勾选不可用的模型。'
    : !enabled.size ? '请至少启用一个模型。'
    : enabled.size > 500 ? '最多可启用 500 个模型。'
    : !enabled.has(model) ? '请从已启用的模型中选择默认模型。' : '';
  const canSave = catalog && !invalid && !error && !saving && (dirty || !catalog.explicit);

  async function save() {
    if (!catalog || !canSave) return;
    setSaving(true);
    try {
      const input: AgentModelCatalogInput = { expectedRevision: catalog.revision, models: [...enabled], model };
      onSaved(await api<AgentProfile>(url, {
        method: 'PUT', body: JSON.stringify(input), signal: AbortSignal.timeout(30_000),
      }));
    } catch (reason) {
      setError(errorMessage(reason) + ' 请刷新模型后再操作。');
      setSaving(false);
    }
  }

  return <dialog className="agent-model-dialog agent-catalog" ref={ref} aria-labelledby="agent-catalog-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <div className="agent-section-heading">
      <h2 id="agent-catalog-title">管理 {label} 模型</h2>
      <button className="secondary-button" disabled={saving || !catalog && !error} onClick={() => {
        if (!dirty || error || window.confirm('刷新会放弃未保存的勾选和默认模型，继续吗？')) setRefresh(value => value + 1);
      }}>刷新模型</button>
    </div>
    {error && <p className="agent-error" role="alert">{error}</p>}
    {!catalog && !error && <p role="status">正在读取上游模型…</p>}
    {catalog && <>
      {catalog.endpoint && <p>Endpoint <code>{catalog.endpoint}</code></p>}
      <p>上游返回 {upstream.size} 个模型，已勾选 {enabled.size} 个。{!catalog.explicit && '保存后仅启用勾选项。'}</p>
      {names.length > 0 && <>
        <input type="search" aria-label="筛选模型" placeholder="筛选模型" value={query} onChange={event => setQuery(event.target.value)} />
        <div className="agent-catalog-list">
          <div className="agent-catalog-row"><span>启用</span><span>模型</span><span>默认</span></div>
          {!visible.length && <p>没有匹配的模型。</p>}
          {visible.map(name => {
            const checked = enabled.has(name);
            const reason = unavailable(name);
            return <div className="agent-catalog-row" key={name}>
              <label>
                <input type="checkbox" aria-label={'启用 ' + name} checked={checked} disabled={saving || !!error || !checked && !!reason}
                  onChange={() => {
                    const next = new Set(enabled);
                    if (checked) {
                      next.delete(name);
                      if (name === model) setModel('');
                    } else next.add(name);
                    setEnabled(next);
                  }} />
                <span>{name}{reason && <small>{reason}</small>}</span>
              </label>
              <label>
                <input type="radio" name="default-model" aria-label={'默认 ' + name} checked={model === name}
                  disabled={saving || !!error || !checked || !!reason} onChange={() => setModel(name)} />
              </label>
            </div>;
          })}
        </div>
      </>}
      {invalid && !error && <p role="status">{invalid}</p>}
      <p>更改启用列表后可能需要新建会话。{kind === 'claude-code' && '使用运行时默认值的 Claude 会话会采用新设置。'}</p>
    </>}
    <footer className="agent-actions">
      <button className="secondary-button" disabled={saving} onClick={onClose}>取消</button>
      <button className="primary-button" disabled={!canSave} onClick={() => void save()}>{saving ? '保存中…' : '确认保存'}</button>
    </footer>
  </dialog>;
}

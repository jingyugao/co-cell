import { useEffect, useState, type FormEvent } from 'react';
import { RESOURCE_DISPLAY_NAME_MAX_LENGTH, RESOURCE_NAME, type ApiResourceHeader, type ApiResourceSettings, type ManagedApiResource } from '../../../protocol/api-resource-types';
import type { RoleCatalog } from '../../../protocol/secret-types';
import { HTTP_TOOL_NAMES } from '../../../protocol/tool-types';
import { api, errorMessage } from '../../lib/api';
import { useDraftStatus } from './DraftGuard';
import EditorDialog from './EditorDialog';
import ExistingToolAccess from './ExistingToolAccess';

const path = '/api/proxy-resources';
type Draft = ApiResourceSettings & { headers: ApiResourceHeader[] };
const initial: Draft = { name: '', displayName: '', description: '', endpoint: '', authHeader: '', authScheme: '', headers: [] };

function resourceDraft(item?: ManagedApiResource): Draft {
  if (!item) return initial;
  const { revision, headerNames, ...settings } = item;
  return { ...settings, displayName: settings.displayName ?? '', headers: (headerNames ?? []).map(name => ({ name })) };
}

export default function ApiResourceManager() {
  const [roles, setRoles] = useState<RoleCatalog>();
  const [items, setItems] = useState<ManagedApiResource[]>([]);
  const [editing, setEditing] = useState<ManagedApiResource | 'new' | null>(null);
  const [draft, setDraft] = useState(initial);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const saved = editing && editing !== 'new' ? editing : undefined;
  const baseline = resourceDraft(saved);
  const dirty = editing !== null && (key !== '' || JSON.stringify(draft) !== JSON.stringify(baseline));
  const guard = useDraftStatus('api-resource', dirty, busy);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setRoles(undefined);
    void api<RoleCatalog>('/api/tool-roles', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setRoles(value);
    }).catch(() => { if (!controller.signal.aborted) setError('无法读取授权角色，请刷新列表。'); });
    void api<ManagedApiResource[]>(path, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setItems(value);
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload]);

  function start(item?: ManagedApiResource) {
    setDraft(resourceDraft(item)); setKey(''); setError(''); setEditing(item ?? 'new');
  }
  function changeHeader(index: number, change: Partial<ApiResourceHeader>) {
    setDraft(current => ({ ...current, headers: current.headers.map((header, i) => i === index ? { ...header, ...change } : header) }));
  }
  function close() {
    if (!busy && (!guard || guard.canLeave(['api-resource']))) { setEditing(null); setDraft(initial); setKey(''); setError(''); }
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editing || busy) return;
    const creating = editing === 'new';
    setBusy(true); setError('');
    try {
      const item = await api<ManagedApiResource>(creating ? path : path + '/' + editing.name, {
        method: creating ? 'POST' : 'PUT',
        body: JSON.stringify({ ...draft, ...(!creating && { revision: editing.revision }), ...(key && { apiKey: key }) }),
      });
      setItems(current => [...current.filter(row => row.name !== item.name), item].sort((a, b) => a.name.localeCompare(b.name)));
      setEditing(null); setDraft(initial); setKey('');
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }
  async function remove(item: ManagedApiResource) {
    if (!window.confirm('删除 API 资源 ' + item.name + ' 并撤销所有角色对它的访问权限？')) return;
    setBusy(true); setError('');
    try {
      await api(path + '/' + item.name, { method: 'DELETE', body: JSON.stringify({ revision: item.revision }) });
      setItems(current => current.filter(row => row.name !== item.name));
      setReload(value => value + 1);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }
  return <section aria-labelledby="api-resources-title">
    <div className="connections-heading">
      <div><h2 id="api-resources-title">服务与认证</h2><p>配置上游地址和认证后，在「角色权限」勾选服务，再到「项目授权」关联角色。</p></div>
      <div className="tool-manager-actions">
        <button className="secondary-button" disabled={loading || busy} onClick={() => setReload(value => value + 1)}>刷新列表</button>
        <button className="primary-button" disabled={loading || busy} onClick={() => start()}>新建服务</button>
      </div>
    </div>
    {roles && <ExistingToolAccess catalog={roles} />}
    <div className="api-guide">
      <p><strong>沙箱调用</strong>　用 <code>co-cell api list</code> 查看项目获准调用的独立 API 服务。实际请求才能验证上游连通性与认证。</p>
      <p><strong>并行试用 CLI</strong>　例如新建 <code>glab-http</code> 服务并授权，再到「高级」添加同名工具，选择 HTTP 中转。原有 <code>glab</code> 保持不变。</p>
      <p><strong>本地凭据</strong>　站点可在沙箱 HOME 初始化 Git 和 MySQL 明文凭据，角色变更不会撤销本地访问。</p>
    </div>
    {error && !editing && <p className="connections-error" role="alert">{error}</p>}
    {loading ? <p role="status">正在读取资源…</p> : !items.length ? <p className="connections-empty">暂无 API 服务</p>
      : <div className="connections-grid">{items.map(item => {
        const grants = roles?.roles.filter(role => role.apiResources?.includes(item.name));
        const cli = roles?.httpTools?.find(tool => tool.name === item.name);
        return <article key={item.name} className="connection-card">
        <div className="connection-profile-title"><h3>{item.displayName || item.name}</h3><span>已配置</span></div>{item.description && <p>{item.description}</p>}
        <dl className="api-resource-details">
          {item.displayName && item.displayName !== item.name && <><dt>服务名</dt><dd>{item.name}</dd></>}
          <dt>上游地址</dt><dd>{item.endpoint}</dd>
          <dt>认证与请求头</dt><dd>{[item.authHeader, ...(item.headerNames ?? [])].filter(Boolean).join('、') || '无'}</dd>
          <dt>授权角色</dt><dd>{grants ? grants.map(role => role.name).join('、') || '尚未授权' : '未知'}</dd>
          <dt>调用示例</dt><dd><code>co-cell api get {item.name} /</code></dd>
          {HTTP_TOOL_NAMES.some(name => name === item.name) && <><dt>CLI 中转</dt><dd>{!roles?.httpTools ? '未知'
            : cli ? cli.enabled ? '已配置 HTTP 中转' : '同名工具已停用' : '未配置，请在高级中设置同名工具'}</dd></>}
        </dl>
        <div className="tool-manager-actions"><button className="secondary-button" disabled={busy} onClick={() => start(item)}>编辑</button>
          <button className="secondary-button" disabled={busy} onClick={() => void remove(item)}>删除</button></div>
      </article>; })}</div>}
    {editing && <EditorDialog title={editing === 'new' ? '新建 API 服务' : '编辑 ' + (editing.displayName || editing.name)} busy={busy} error={error} onClose={close}>
      <form className="secret-form" onSubmit={save}>
        <p className="tool-permission-help">密钥和请求头值仅写入服务端。更换上游时请重新填写。CLI 中转使用同名服务（{HTTP_TOOL_NAMES.filter(name => !name.endsWith('-http')).join('、')}）。可用同名 -http 后缀工具和服务并行试用，例如 glab-http。</p>
        <label>服务名<input required disabled={busy || editing !== 'new'} pattern={RESOURCE_NAME.source} placeholder="es"
          value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label>显示名（可选）<input maxLength={RESOURCE_DISPLAY_NAME_MAX_LENGTH} placeholder={draft.name || '留空时使用服务名'}
          value={draft.displayName} onChange={e => setDraft({ ...draft, displayName: e.target.value })} /></label>
        <label>用途<input maxLength={500} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
        <label>上游地址<input type="url" required maxLength={2048} placeholder="http://service:9200" value={draft.endpoint}
          onChange={e => setDraft({ ...draft, endpoint: e.target.value })} /></label>
        <fieldset className="api-resource-headers"><legend>额外请求头</legend>
          {draft.headers.map((header, index) => {
            const canRetain = saved?.endpoint === draft.endpoint && saved.headerNames?.some(name => name.toLowerCase() === header.name.trim().toLowerCase());
            return <div className="api-resource-header-row" key={index}>
              <label>Header 名称<input required aria-label={`Header 名称 ${index + 1}`} maxLength={128} value={header.name}
                placeholder="例如 X-Tenant-ID" onChange={e => changeHeader(index, { name: e.target.value })} /></label>
              <label>Header 值<input type="password" autoComplete="new-password" aria-label={`Header 值 ${index + 1}`}
                required={!canRetain} maxLength={8192} placeholder={canRetain ? '留空保留原值' : '输入请求头的值'}
                value={header.value ?? ''} onChange={e => changeHeader(index, { value: e.target.value || undefined })} /></label>
              <button type="button" className="secondary-button" aria-label={`移除请求头 ${index + 1}`}
                onClick={() => setDraft({ ...draft, headers: draft.headers.filter((_, i) => i !== index) })}>移除</button>
            </div>;
          })}
          <button type="button" className="secondary-button" disabled={draft.headers.length >= 64}
            onClick={() => setDraft({ ...draft, headers: [...draft.headers, { name: '' }] })}>添加请求头</button>
        </fieldset>
        <label>API Key 认证头（可选）<input required={Boolean(key || draft.authScheme)} maxLength={128} placeholder="Authorization 或 token" value={draft.authHeader}
          onChange={e => setDraft({ ...draft, authHeader: e.target.value })} /></label>
        <label>认证前缀（可选）<input maxLength={64} placeholder="例如 ApiKey 或 Bearer，原始 token 留空" value={draft.authScheme}
          onChange={e => setDraft({ ...draft, authScheme: e.target.value })} /></label>
        <label>API Key<input type="password" autoComplete="new-password" required={Boolean(draft.authHeader) && (draft.endpoint !== saved?.endpoint || draft.authHeader.toLowerCase() !== saved?.authHeader.toLowerCase())}
          maxLength={8192} placeholder={editing === 'new' ? '' : '留空保留原密钥，更换上游时需重新填写'} value={key} onChange={e => setKey(e.target.value)} /></label>
        <div className="secret-actions"><button className="primary-button" disabled={busy}>{busy ? '保存中…' : '保存服务'}</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={close}>取消</button></div>
      </form>
    </EditorDialog>}
  </section>;
}

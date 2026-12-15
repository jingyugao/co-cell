import { useEffect, useRef, useState } from 'react';
import type { ProjectRoleState, RoleCatalog, ToolCatalogEntry, ToolPermission } from '../../../protocol/secret-types';
import { api, errorMessage } from '../../lib/api';
import { existingToolRoute } from '../connections/ExistingToolAccess';
import { useDraftStatus } from '../connections/DraftGuard';
import '../connections/SecretManager.css';

type Selection = 'none' | string;
export default function ProjectToolGrants({ projectId, name, onClose }: { projectId: string; name: string; onClose: () => void }) {
  const roleBase = `/api/projects/${projectId}/tool-role`;
  const [state, setState] = useState<ProjectRoleState | null>(null), [catalog, setCatalog] = useState<RoleCatalog | null>(null);
  const [tools, setTools] = useState<ToolCatalogEntry[] | null>(null);
  const [selection, setSelection] = useState<Selection>('none');
  const [loading, setLoading] = useState(true), [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useDraftStatus('project-role', loaded && selection !== (state?.roleId ?? 'none'), busy);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setLoaded(false); setError('');
    void Promise.all([
      api<ProjectRoleState>(roleBase, { signal: controller.signal }),
      api<RoleCatalog>('/api/tool-roles', { signal: controller.signal }),
      api<ToolCatalogEntry[]>('/api/tools', { signal: controller.signal }),
    ]).then(([roleState, roleCatalog, toolCatalog]) => {
      if (controller.signal.aborted) return;
      setState(roleState); setCatalog(roleCatalog); setTools(toolCatalog);
      setSelection(roleState.roleId ?? 'none');
      setLoaded(true);
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [roleBase]);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  const role = catalog?.roles.find(item => item.id === selection);
  async function save() {
    if (!state || !catalog || !tools || !loaded) return;
    setBusy(true); setError('');
    try {
      await api<ProjectRoleState>(roleBase, { method: 'PUT', body: JSON.stringify({ roleId: selection === 'none' ? null : selection }) });
      onClose();
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return <div className="tool-grants-dialog" onClick={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section className="tool-grants-panel tool-secret-picker" ref={panel} role="dialog" aria-modal="true" aria-label={`${name} 工具权限`}
      onKeyDown={event => {
        if (event.key === 'Escape' && !busy) { event.stopPropagation(); onClose(); }
        if (event.key !== 'Tab') return;
        const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }}>
      <div className="tool-secret-heading"><h2>{name} · 工具权限</h2><button type="button" className="secondary-button" disabled={busy} onClick={onClose}>关闭</button></div>
      <p className="tool-secret-description">角色控制 HTTP 中转和受保护工具。站点初始化的 Git、MySQL 本地明文凭据保存在沙箱 HOME，修改角色不会撤销这些凭据。</p>
      {error && <p className="connections-error" role="alert">{error}</p>}
      {loading ? <p role="status">正在读取项目工具权限…</p> : loaded && <>
        <p className="tool-secret-note">当前角色 · {state?.roleId ? catalog?.roles.find(item => item.id === state.roleId)?.name ?? '角色已不存在' : '无'}<br />
          已授权 API · {state?.apiResources?.join('、') || '无'}<br />
          已授权工具 · {state?.permissions?.filter(item => item.enabled && !catalog?.httpTools?.some(tool => tool.name === item.tool)).map(item => item.tool).join('、') || '无'}</p>
        <fieldset className="project-role-options" disabled={busy}>
          <legend>项目角色</legend>
          {catalog?.roles.map(item => <label className={`tool-secret-option${selection === item.id ? ' is-selected' : ''}`} key={item.id}>
            <input type="radio" name="project-role" checked={selection === item.id} onChange={() => setSelection(item.id)} />
            <span>{item.name}</span>{item.id === catalog.defaultRoleId && <small>默认角色</small>}
          </label>)}
          <label className={`tool-secret-option${selection === 'none' ? ' is-selected' : ''}`}><input type="radio" name="project-role" checked={selection === 'none'} onChange={() => setSelection('none')} /><span>不分配角色</span></label>
        </fieldset>
        {!role && selection !== 'none' ? <p className="tool-secret-note" role="status">当前项目关联的角色已不存在。请明确选择一个角色或“不分配角色”后保存。</p> : role && <section className="project-role-preview" aria-label={`${role.name} 权限预览`}>
          <h3>{role.name} · 权限预览</h3>
          {!!role.apiResources?.length && <p>API 服务 · {role.apiResources.map(name => catalog?.availableApiResources && !catalog.availableApiResources.includes(name) ? name + '（未配置）' : name).join('、')}</p>}
          {!role.permissions.some(permission => permission.enabled) ? <p className="tool-secret-note">未授权受保护工具。</p> : <ul>{role.permissions.filter(permission => permission.enabled).map(permission => <PermissionPreview key={permission.tool} permission={permission} tools={tools!} route={existingToolRoute(catalog!, permission.tool)} />)}</ul>}
        </section>}
      </>}
      <div className="tool-secret-actions"><button className="secondary-button" disabled={busy} onClick={onClose}>取消</button>
        <button className="primary-button" disabled={busy || !loaded || !catalog || !tools || loading || (!role && selection !== 'none')} onClick={() => void save()}>{busy ? '保存中…' : '保存'}</button></div>
    </section>
  </div>;
}

function PermissionPreview({ permission, tools, route }: { permission: ToolPermission; tools: ToolCatalogEntry[]; route?: string }) {
  const entry = tools.find(tool => tool.name === permission.tool);
  const names = permission.credentials ?? [];
  return <li><strong>{permission.tool}</strong>{route && <span>{route}</span>}
    {entry?.kind === 'tool' && entry.httpResource && <span>{entry.name === 'meegle' ? '仅系统内置只读调用' : '旧授权，仅恢复原生工具后生效'}</span>}{['git', 'mysql'].includes(permission.tool) && <span>仅限旧版受保护入口</span>}{names.map(name => {
    const missing = entry?.kind === 'tool-with-credential' && !entry.credentials.includes(name);
    return <code key={name}>{name}{missing ? ' · 已不存在' : ''}</code>;
  })}{entry?.kind === 'tool-with-credential' && !names.length && <span>未选择连接</span>}</li>;
}

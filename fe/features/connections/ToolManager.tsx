import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { HTTP_TOOL_NAMES, type DynamicTool, type DynamicToolCreateInput, type DynamicToolInput } from '../../../protocol/tool-types';
import type { ToolScript } from '../../../protocol/tool-script-types';
import type { ToolCatalogEntry } from '../../../protocol/secret-types';
import { TOOL_NAME_PATTERN } from '../../../util/tool-secrets';
import { MAX_TOOL_TIMEOUT_MS, validToolEntry, validateToolOptions } from '../../../util/dynamic-tool-config.mjs';
import { api, errorMessage } from '../../lib/api';
import ToolCredentialBrowser from './ToolCredentialBrowser';
import EditorDialog from './EditorDialog';
import ScriptPreview from './ScriptPreview';
import { SCRIPT_BINDINGS } from './tool-script-context';
import type { ScriptBinding } from './tool-script-context';
import { useDraftStatus } from './DraftGuard';
import './ToolManager.css';

type Editor = DynamicTool | 'new' | null;
type Draft = Pick<DynamicToolInput, 'name' | 'enabled' | 'permissionScriptId' | 'credentialParseScriptId' | 'credentialSaveScriptId'> & {
  credentialMode: NonNullable<DynamicToolInput['credentialMode']>;
  credentialPath: string;
  executable: string;
  packageVersion: string;
  envText: string;
  instructions: string;
};

const blank: Draft = {
  name: '', enabled: true, credentialMode: 'shared', credentialPath: '', permissionScriptId: '', credentialParseScriptId: '', credentialSaveScriptId: '',
  executable: '', packageVersion: '', envText: '', instructions: '',
};
const catalogChanged = () => window.dispatchEvent(new Event('cocell:tool-catalog-changed'));

function readJson<T>(value: string, expected: string): T {
  try { return JSON.parse(value) as T; }
  catch { throw new Error(`${expected} 必须是有效 JSON`); }
}

function ScriptSelector({ label, binding, value, scripts, required, onChange, onPreview }: {
  label: string; binding: ScriptBinding; value: string; scripts: ToolScript[]; required?: boolean;
  onChange: (value: string) => void; onPreview: (script: ToolScript) => void;
}) {
  const selected = scripts.find(script => script.id === value);
  return <div className="tool-script-selector">
    <label>{label}<select aria-label={label} required={required} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">不使用{label}</option>{value && !selected && <option value={value}>引用的脚本不存在（清除引用）</option>}
      {scripts.map(script => <option key={script.id} value={script.id}>{script.name} · {script.language === 'bash' ? 'Bash' : 'TypeScript'}</option>)}
    </select></label>
    <button type="button" className="secondary-button" disabled={!selected} onClick={() => selected && onPreview(selected)} aria-label={`查看${label}${label.endsWith('脚本') ? '' : '脚本'}`}>查看脚本</button>
    <p className="tool-script-selector-help">{binding.trigger} · {selected ? `${selected.language === 'bash' ? 'Bash' : 'TypeScript'} · v${selected.version}` : value ? '引用的脚本不存在，请重新选择。' : binding.fallback}</p>
  </div>;
}

function HttpToolHelp({ name }: { name: string }) {
  const adapter = name.replace(/-http$/, '');
  return <div className="tool-permission-help">
    <p>需要新版 Harness 和同名 API 服务授权。HTTP 请求使用服务端配置的身份，返回原始响应。原生参数、凭据和脚本保留，普通中转请求不使用这些配置。</p>
    {adapter === 'glab' && <p>上游地址需包含 <code>/api/v4</code>。支持合并请求和议题的 list、view，可用 <code>-R group/project</code> 指定仓库。</p>}
    {adapter === 'lark-cli' && <p>上游地址不含 <code>/open-apis</code>。支持 wiki spaces get、get_node、list，wiki nodes list，sheets spreadsheets get 和 drive files list。单次读取一页，不支持 --as 和 docs +fetch。</p>}
    {adapter === 'meegle' && <p>上游地址不含 <code>/open_api</code>。支持 workitem meta-create-fields 读取创建字段。原生 MCP 查询和登录仍需原有入口。</p>}
    <code>co-cell {name} api {adapter === 'glab' ? '<path>' : 'GET <path>'}</code>
    <br /><code>co-cell help {name}</code>
  </div>;
}

export default function ToolManager() {
  const [items, setItems] = useState<DynamicTool[]>([]);
  const [catalog, setCatalog] = useState<ToolCatalogEntry[]>([]);
  const [scripts, setScripts] = useState<ToolScript[]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [editing, setEditing] = useState<Editor>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [argsText, setArgsText] = useState('[]');
  const [credentialPathsText, setCredentialPathsText] = useState('');
  const [embeddedCredentialOpen, setEmbeddedCredentialOpen] = useState(false);
  const [preview, setPreview] = useState<{ id: string; binding: ScriptBinding; toolName: string } | null>(null);
  const previewScript = scripts.find(script => script.id === preview?.id);
  const [browsing, setBrowsing] = useState<string | null>(null);
  const httpMode = draft.credentialMode === 'http';
  const supportsHttp = HTTP_TOOL_NAMES.some(name => name === draft.name.trim());
  const editorBaseline = useRef('');
  const editorDirty = editing !== null && JSON.stringify({ draft, argsText, credentialPathsText }) !== editorBaseline.current;
  const draftGuard = useDraftStatus('tool-editor', editorDirty, busy && editing !== null);

  const tools = useMemo(() => [...new Set([...catalog.map(item => item.name), ...items.map(item => item.name)])].sort(), [catalog, items]);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api<DynamicTool[]>('/api/tool-definitions', { signal: controller.signal }),
      api<ToolCatalogEntry[]>('/api/tools', { signal: controller.signal }),
      api<ToolScript[]>('/api/tool-scripts', { signal: controller.signal }),
    ]).then(([definitions, entries, availableScripts]) => {
      if (!controller.signal.aborted) { setItems(definitions); setCatalog(entries); setScripts(availableScripts); }
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    const scriptListChanged = () => {
      void api<ToolScript[]>('/api/tool-scripts', { signal: controller.signal }).then(values => { if (!controller.signal.aborted) setScripts(values); }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    };
    const toolListChanged = () => {
      void api<ToolCatalogEntry[]>('/api/tools', { signal: controller.signal }).then(setCatalog)
        .catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    };
    window.addEventListener('cocell:tool-scripts-changed', scriptListChanged);
    window.addEventListener('cocell:tool-catalog-changed', toolListChanged);
    return () => { controller.abort(); window.removeEventListener('cocell:tool-scripts-changed', scriptListChanged); window.removeEventListener('cocell:tool-catalog-changed', toolListChanged); };
  }, []);

  async function reload() {
    setBusy(true); setError(''); setMessage('');
    try {
      const [definitions, entries, availableScripts] = await Promise.all([api<DynamicTool[]>('/api/tool-definitions'), api<ToolCatalogEntry[]>('/api/tools'), api<ToolScript[]>('/api/tool-scripts')]);
      setScripts(availableScripts);
      setItems(definitions); setCatalog(entries);
      if (editing && editing !== 'new') {
        const latest = definitions.find(item => item.name === editing.name);
        if (!latest || latest.version !== editing.version) {
          setMessage('工具已被其他操作修改。当前草稿已保留；取消编辑后重新打开工具，可读取最新配置。');
          return;
        }
      }
      setMessage('工具目录已刷新。当前编辑内容已保留。');
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  function start(item?: DynamicTool) {
    if (draftGuard && !draftGuard.canLeave(['tool-editor', 'credential-browser'])) return;
    setBrowsing(null);
    setEmbeddedCredentialOpen(Boolean(item));
    const nextDraft: Draft = item ? {
      ...blank, name: item.name, enabled: item.enabled, credentialMode: item.credentialMode ?? 'shared', credentialPath: item.credentialPath ?? '',
      permissionScriptId: item.permissionScriptId ?? '', credentialParseScriptId: item.credentialParseScriptId ?? '', credentialSaveScriptId: item.credentialSaveScriptId ?? '',
      executable: item.executable, packageVersion: item.packageVersion ?? '', instructions: item.instructions ?? '',
    } : { ...blank };
    const nextArgs = JSON.stringify(item?.args ?? [], null, 2);
    const nextPaths = (item?.credentialPaths ?? []).join('\n');
    editorBaseline.current = JSON.stringify({ draft: nextDraft, argsText: nextArgs, credentialPathsText: nextPaths });
    setDraft(nextDraft);
    setArgsText(nextArgs);
    setCredentialPathsText(nextPaths);
    setError(''); setMessage(''); setEditing(item ?? 'new');
  }

  function setField<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }

  function closeEditor() {
    if (!busy && (!draftGuard || draftGuard.canLeave(['tool-editor', 'credential-browser']))) {
      setEmbeddedCredentialOpen(false);
      setEditing(null);
    }
  }

  function nativeFields(item?: DynamicTool): Partial<DynamicToolInput> {
    if (httpMode && draft.name !== 'meegle') return {};
    const credentialPath = draft.credentialPath.trim();
    if (draft.credentialMode === 'named') {
      if (!credentialPath) throw new Error('命名凭据模式需要填写主凭据文件路径');
      if (!draft.credentialParseScriptId) throw new Error('命名凭据模式需要配置 Load hook');
      if (!draft.permissionScriptId) throw new Error('命名凭据模式需要配置权限检查脚本');
    }
    const executable = draft.executable.trim() || draft.name.trim();
    const packageVersion = draft.packageVersion.trim() || undefined;
    if (packageVersion && !/^[a-f0-9]{64}$/.test(packageVersion)) throw new Error('请填写已有工具包的 64 位小写十六进制版本号');
    const args = readJson<unknown>(argsText, '启动参数');
    if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) throw new Error('启动参数必须是字符串数组');
    const env = draft.envText.trim() ? readJson<Record<string, string>>(draft.envText, '环境变量') : item?.env ?? {};
    if (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(value => typeof value !== 'string'))
      throw new Error('环境变量必须是值为字符串的 JSON 对象');
    if (!credentialPath && Object.values(env).some(value => value.includes('${CREDENTIAL}')))
      throw new Error('使用 ${CREDENTIAL} 时必须填写主凭据文件路径');
    // The server still validates unchanged absolute paths from older definitions.
    const retainedPath = !packageVersion && !item?.packageVersion && executable === item?.executable && executable.startsWith('/');
    if (!retainedPath && !validToolEntry(executable, !!packageVersion))
      throw new Error('请检查可执行文件路径，工具包内需使用相对路径');
    try {
      validateToolOptions({ args, env, timeoutMs: item?.timeoutMs ?? MAX_TOOL_TIMEOUT_MS });
    } catch (error) {
      throw new Error(errorMessage(error).includes('environment')
        ? '请检查环境变量的名称、大小和占位符，不能覆盖 HOME、PATH 等保留变量'
        : '请检查启动参数和超时时间');
    }
    const credentialPaths = credentialPathsText.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    return {
      executable: item || draft.executable.trim() ? executable : undefined,
      packageVersion,
      args: item || args.length ? args : undefined,
      env: item || draft.envText.trim() ? env : undefined,
      instructions: item || draft.instructions ? draft.instructions : undefined,
      credentialPath: credentialPath || undefined,
      credentialPaths: credentialPaths.length ? credentialPaths : undefined,
      permissionScriptId: draft.permissionScriptId || undefined,
      credentialParseScriptId: draft.credentialParseScriptId || undefined,
      credentialSaveScriptId: draft.credentialSaveScriptId || undefined,
    };
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (draftGuard && !draftGuard.canLeave(['credential-browser'])) return;
    if (editing && editing !== 'new' && (editing.credentialMode === 'http') !== httpMode &&
      !window.confirm(httpMode
        ? '切换后，CLI 只支持中转命令，并按同名 API 服务授权。旧版命令可能无法运行，原生权限脚本不限制 API 调用。确认切换？'
        : '恢复原生工具后，已有受保护工具授权和原生凭据可能重新生效。API 服务授权仍会保留。确认切换？')) return;
    setEmbeddedCredentialOpen(false);
    setBusy(true); setError(''); setMessage('');
    try {
      if (!editing) return;
      const creating = editing === 'new';
      const changes: DynamicToolCreateInput = {
        name: draft.name.trim(), enabled: draft.enabled,
        credentialMode: draft.credentialMode !== 'shared' || (!creating && editing.credentialMode !== undefined)
          ? draft.credentialMode : undefined,
        ...nativeFields(creating ? undefined : editing),
      };
      let body: object = changes;
      if (!creating) {
        const { createdAt: _createdAt, updatedAt: _updatedAt, ...settings } = editing;
        body = { ...settings, ...changes };
      }
      const saved = await api<DynamicTool>(creating ? '/api/tool-definitions' : `/api/tool-definitions/${encodeURIComponent(draft.name)}`, {
        method: creating ? 'POST' : 'PUT',
        body: JSON.stringify(body),
      });
      setItems(current => [saved, ...current.filter(item => item.name !== saved.name)]);
      setEditing(null); catalogChanged();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); setEmbeddedCredentialOpen(true); }
  }

  async function remove(item: DynamicTool) {
    if (!window.confirm(`删除工具 ${item.name}？`)) return;
    setBusy(true); setError(''); setMessage('');
    try {
      await api(`/api/tool-definitions/${encodeURIComponent(item.name)}`, { method: 'DELETE', body: JSON.stringify({ version: item.version }) });
      setItems(current => current.filter(value => value.name !== item.name)); catalogChanged();
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  function toggleBrowser(name: string) {
    if (draftGuard && !draftGuard.canLeave(['tool-editor', 'credential-browser'])) return;
    setBrowsing(current => current === name ? null : name);
  }

  return <section className="tool-manager" aria-labelledby="dynamic-tools-title">
    <div className="connections-heading"><div><h2 id="dynamic-tools-title">工具管理</h2><p>原生工具需在运行环境中预装或使用已有工具包。保存后请在角色权限中授权。支持 HTTP 中转的工具也可配置同名 API 服务。站点初始化的 Git、MySQL 本地凭据不受此处控制。</p></div>
      <div className="tool-manager-actions"><button className="secondary-button" disabled={busy} onClick={() => void reload()}>刷新目录</button><button className="primary-button" disabled={busy} onClick={() => start()}>添加工具</button></div></div>
    {error && !editing && <p className="connections-error" role="alert">{error}</p>}{message && <p className="connections-message" role="status">{message}</p>}
    {editing && <EditorDialog title={editing === 'new' ? '添加工具' : `编辑工具：${editing.name}`} busy={busy} error={error} onClose={closeEditor}>
      <form className="secret-form tool-definition-form" onSubmit={event => void save(event)}>
      <div className="tool-form-grid">
        <label>工具名<input required maxLength={64} pattern={TOOL_NAME_PATTERN.source} value={draft.name} disabled={editing !== 'new'} onChange={event => {
          const name = event.target.value;
          const trial = name.endsWith('-http') && HTTP_TOOL_NAMES.some(tool => tool === name);
          setDraft({ ...draft, name, credentialMode: trial ? 'http' : httpMode ? 'shared' : draft.credentialMode });
        }} placeholder="例如 acme" /></label>
        <label className="tool-enabled"><input type="checkbox" checked={draft.enabled} onChange={event => setField('enabled', event.target.checked)} />启用</label>
      </div>
      <label>凭据模式<select aria-label="凭据模式" value={draft.credentialMode} onChange={event => {
        if (draftGuard && !draftGuard.canLeave(['credential-browser'])) return;
        setField('credentialMode', event.target.value as Draft['credentialMode']);
      }}>
        <option value="shared">共享凭据</option><option value="named">命名凭据</option>
        {supportsHttp && <option value="http" disabled={editing !== 'new' && editing.credentialMode === 'named'}>HTTP 中转</option>}
      </select></label>
      {supportsHttp && editing !== 'new' && editing.credentialMode === 'named' && <p className="tool-permission-help">命名凭据不能直接切换到 HTTP 中转，请先核对并移除命名授权。</p>}
      {httpMode && <HttpToolHelp name={draft.name.trim()} />}
      {(!httpMode || draft.name === 'meegle') && <>
      {httpMode && <p className="tool-permission-help">下方原生配置仅供系统内置 Meegle 只读调用使用。</p>}
      <div className="tool-form-grid">
        <label>可执行文件<input maxLength={1024} value={draft.executable} onChange={event => setField('executable', event.target.value)} placeholder={draft.name || '默认同工具名'} /></label>
        <label>工具包版本<input maxLength={64} value={draft.packageVersion} onChange={event => setField('packageVersion', event.target.value)} placeholder="留空使用预装程序" /></label>
      </div>
      <p className="tool-permission-help">工具名用于调用。可执行文件留空时默认同名，也可填预装命令，如 kubectl。使用已有工具包时，填入版本摘要和包内可执行文件的相对路径。</p>
      <label>使用说明<textarea maxLength={16000} rows={2} value={draft.instructions} onChange={event => setField('instructions', event.target.value)} placeholder="可选，说明调用方式和凭据选择参数" /></label>
      <label>启动参数（JSON 字符串数组）<textarea aria-label="启动参数（JSON 字符串数组）" className="tool-json" rows={3} spellCheck={false} value={argsText} onChange={event => setArgsText(event.target.value)} /></label>
      <label>主凭据文件路径<input aria-label="主凭据文件路径" value={draft.credentialPath} required={draft.credentialMode === 'named'} onChange={event => setField('credentialPath', event.target.value)} placeholder="例如 .ssh/config" /></label>
      <label>环境变量（JSON 对象）<textarea className="tool-json" rows={2} spellCheck={false} autoComplete="off" placeholder={'{"KUBECONFIG":"${CREDENTIAL}"}'} value={draft.envText} onChange={event => setField('envText', event.target.value)} /></label>
      <p className="tool-permission-help">主路径相对受保护的 HOME，请先准备好原生配置。环境变量值可引用 <code>{'${HOME}'}</code> 和主文件路径 <code>{'${CREDENTIAL}'}</code>，请勿填入密钥。
        {editing !== 'new' && Object.keys(editing.env).length > 0 && <> 已配置 {Object.keys(editing.env).join('、')}。留空保留，填写后整体替换，输入 <code>{'{}'}</code> 清空。</>}
      </p>
      <ScriptSelector label="权限检查脚本" binding={SCRIPT_BINDINGS[0]} value={draft.permissionScriptId ?? ''} scripts={scripts} required={draft.credentialMode === 'named'}
        onChange={value => setField('permissionScriptId', value)} onPreview={script => setPreview({ id: script.id, binding: SCRIPT_BINDINGS[0], toolName: draft.name })} />
      <p className="tool-permission-help">权限脚本读取 input.args 和 input.permission，返回允许或拒绝结果；项目角色授权始终生效。命名凭据模式还需返回 {'{allow: true, credential: "名称"}'}。</p>
      <details className="tool-credential-settings">
        <summary>凭据配置</summary>
        <label>凭据文件或目录（相对 debug HOME，每行一个）<textarea aria-label="凭据文件或目录" rows={3} spellCheck={false} value={credentialPathsText} onChange={event => setCredentialPathsText(event.target.value)} placeholder="例如 .mylogin.cnf 或 .config/tool" /></label>
        <ScriptSelector label="Load hook" binding={SCRIPT_BINDINGS[1]} value={draft.credentialParseScriptId ?? ''} scripts={scripts} required={draft.credentialMode === 'named'}
          onChange={value => setField('credentialParseScriptId', value)} onPreview={script => setPreview({ id: script.id, binding: SCRIPT_BINDINGS[1], toolName: draft.name })} />
        <ScriptSelector label="Save hook" binding={SCRIPT_BINDINGS[2]} value={draft.credentialSaveScriptId ?? ''} scripts={scripts}
          onChange={value => setField('credentialSaveScriptId', value)} onPreview={script => setPreview({ id: script.id, binding: SCRIPT_BINDINGS[2], toolName: draft.name })} />
        <p className="tool-permission-help">Load hook 读取 path、content（原文件 Base64）和 files，可返回文本或 {'{content, encoding, names}'}；encoding 可为 utf8、base64 或 parsed（默认 parsed）。命名凭据模式用 names 提供可授权的名称。</p>
        <p className="tool-permission-help">凭据 hook 还可读取 tool、primaryPath；加密工具可读取 identity 和 targetIdentity。TypeScript 可用 codec.yaml.parse 解析 YAML。</p>
        <p className="tool-permission-help">Save hook 配置后每次保存都会运行，输入 path、编辑后的 content、encoding、original（原文件 Base64）和 files。TypeScript 返回规范文件 Base64；Bash 可将原始字节写到 stdout，或更新临时 HOME 中的暂存文件。</p>
        {editing === 'new' ? <p className="tool-permission-help">保存后可在「查看凭据」中检查已有文件。</p> : embeddedCredentialOpen && editing && <ToolCredentialBrowser key={`editor-${editing.name}`} tool={editing.name} embedded onClose={() => setEmbeddedCredentialOpen(false)} />}
      </details>
      </>}
      <div className="secret-actions"><button className="primary-button" disabled={busy || !draft.name.trim()}>{busy ? '保存中…' : '保存工具'}</button><button type="button" className="secondary-button" disabled={busy} onClick={closeEditor}>取消</button></div>
      </form>
    </EditorDialog>}
    {loading ? <p role="status">正在读取工具目录…</p> : !tools.length ? <div className="connections-empty">工具目录为空。</div> : <div className="secret-list tool-definition-list">{tools.map(name => {
      const item = items.find(value => value.name === name);
      const entry = catalog.find(value => value.name === name);
      return <article className="connection-card" key={name} aria-label={name}>
        <div className="connection-profile-title"><strong>{name}</strong><span>{item ? (item.enabled ? '启用' : '停用') : '未找到工具定义'}</span></div>
        {entry?.kind === 'tool-with-credential' && <p className="tool-credential-summary">连接：{entry.credentials.length ? entry.credentials.join('、') : '暂无已登记连接'}</p>}
        {item?.credentialMode === 'http' && <p className="tool-credential-summary">HTTP 中转 · 需要同名 API 服务授权</p>}
        {item && item.credentialMode !== 'http' && <section className="tool-script-summary" aria-label={`${name} 脚本`}>
          <h3>脚本与用途</h3><ul>{SCRIPT_BINDINGS.map(binding => {
            const id = item[binding.field], script = scripts.find(value => value.id === id);
            const required = item.credentialMode === 'named' && binding.field !== 'credentialSaveScriptId';
            return <li key={binding.field}><span className="tool-script-purpose">{binding.label}</span>
              {script ? <button type="button" className="tool-script-link" onClick={() => setPreview({ id: script.id, binding, toolName: name })}>{script.name}</button>
                : <span className={id || required ? 'tool-script-missing' : 'tool-script-fallback'}>{id ? '引用的脚本不存在' : required ? '缺少必需脚本' : binding.fallback}</span>}
            </li>;
          })}</ul>
        </section>}
        <div className="secret-actions"><button className="secondary-button" disabled={busy || !item} onClick={() => item && start(item)}>编辑</button>{item && <button className="secondary-button" disabled={busy} onClick={() => void remove(item)}>删除</button>}
          {(item?.credentialMode !== 'http' || name === 'meegle') && <button className="secondary-button" disabled={busy} onClick={() => toggleBrowser(name)}>{browsing === name ? '收起凭据' : '查看凭据'}</button>}</div>
        {browsing === name && <ToolCredentialBrowser key={name} tool={name} onClose={() => setBrowsing(null)} />}
      </article>;
    })}</div>}
    {preview && previewScript && <ScriptPreview key={previewScript.id} script={previewScript} tools={items} context={preview.binding} toolName={preview.toolName} onClose={() => setPreview(null)} />}
  </section>;
}

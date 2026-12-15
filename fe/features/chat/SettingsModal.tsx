import { useEffect, useRef, useState } from 'react';
import type { AgentKind, AppConfig, ProjectSummary, Settings, Session } from '../../../protocol/types';
import { Icon } from '../../components/Icon';
import { SandboxVersion } from '../../components/SandboxVersion';
import { errorMessage as message } from '../../lib/api';
import { normalizePermissionMode, permissionModes } from '../../../protocol/permission-modes';
import { effectiveSettings, permissionModeLabels } from './settings';
import { MODEL_OPTIONS } from '../../../util/models';
import './SandboxId.css';

export default function SettingsModal({ agentKind = 'codex', project, settings, session, config, readOnly = false, onClose, onSave, onDelete }: { agentKind?: AgentKind; project: ProjectSummary | null; settings: Settings; session: Session | null; config: AppConfig | null; readOnly?: boolean; onClose: () => void; onSave: (settings: Settings, title: string) => Promise<void>; onDelete: () => Promise<void> }) {
  const [values, setValues] = useState(() => effectiveSettings(settings));
  const sandboxMode = values.executionMode === 'sandbox';
  const strict = project?.centralRuntime && agentKind === 'codex';
  const options = strict ? config?.modelOptions ?? [] : config?.modelOptions;
  const stale = strict && !options?.some(option => option.id === values.modelEntryId && option.model === values.model);
  const hostProject = project?.hostExecution === 'connector';
  const selectedPermission = normalizePermissionMode(values.permissionMode, agentKind) ?? 'default';
  const hostClaude = hostProject && agentKind === 'claude-code';
  const hostPermissionsUnavailable = hostClaude && config?.capabilities.claudePermissionModes !== true;
  const olderClaudeSandbox = sandboxMode && agentKind === 'claude-code' && config?.capabilities.claudePermissionModes === false;
  const codexCommandNetwork = selectedPermission === 'default' || selectedPermission === 'danger-full-access';
  const localReadOnly = Boolean(config?.sandbox?.enabled && !sandboxMode && !hostProject);
  const sandbox = project?.sandbox || session?.sandbox;
  const [title, setTitle] = useState(session?.title || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => setValues(previous => ({ ...previous, [key]: value }));
  function changeExecutionMode(mode: 'local' | 'sandbox') {
    setValues(previous => effectiveSettings({ ...previous, executionMode: mode, networkAccessEnabled: mode === 'sandbox', workingDirectory: mode === 'sandbox' ? config?.sandbox?.workingDirectory || '/home/agent/workspace' : config?.localWorkingDirectory || config?.defaults.workingDirectory || previous.workingDirectory }));
  }
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLInputElement>('input')?.focus();
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) onClose();
      if (event.key === 'Tab') { const focusable = dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)'); if (!focusable?.length) return; const first = focusable[0]; const last = focusable[focusable.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
    }
    document.addEventListener('keydown', keydown); return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
  }, [busy, onClose]);
  async function submit() { if (readOnly) return; setBusy(true); setError(''); try { await onSave(effectiveSettings(values), title); } catch (err) { setError(message(err)); } finally { setBusy(false); } }
  useEffect(() => {
    const id = sandbox?.id;
    const element = dialogRef.current?.querySelector<HTMLElement>('.sandbox-info > span:nth-child(3) > code');
    if (!id || !element) return;
    element.title = id;
    element.setAttribute('aria-label', `Sandbox ID ${id}`);
  }, [sandbox?.id]);
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}><div className="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={dialogRef}><header><div><span className="modal-eyebrow">AGENT CONFIGURATION</span><h2 id="settings-title">设置与连接</h2></div><button className="icon-button" aria-label="关闭设置" disabled={busy} onClick={onClose}><Icon name="close" /></button></header><div className="settings-body"><div className="connection-info"><span className="connection-dot" /><div><strong>{agentKind === 'claude-code' ? 'Claude Code' : 'Codex'}</strong><span>{agentKind === 'claude-code' ? hostProject ? '使用 WSL 的 Claude Code 凭据' : sandboxMode ? '使用服务端为 Sandbox 配置的 Claude Code 凭据' : '本机会话历史' : <>{hostProject ? '使用 WSL 的 Codex 登录与配置' : sandboxMode ? (config?.auth === 'api-key' ? '使用服务端 API Key' : '使用服务端提供的 CoCell 登录凭据') : '本机会话历史'} · v{config?.codexVersion}</>}</span></div></div><fieldset disabled={readOnly || busy || localReadOnly || session?.status === 'running'}>{session && <label>任务名称<input value={title} onChange={event => setTitle(event.target.value)} /></label>}<label>执行环境<select aria-label="执行环境" value={values.executionMode || 'local'} disabled={Boolean(session || project)} onChange={event => changeExecutionMode(event.target.value as 'local' | 'sandbox')}><option value="local" disabled={Boolean(config?.sandbox?.enabled)}>{hostProject ? 'WSL · 已登记的主机' : '本机 · 历史只读'}</option><option value="sandbox" disabled={!config?.sandbox?.enabled}>Sandbox · Agent 在项目沙箱中运行</option></select><small>{localReadOnly || (session && !sandboxMode && !hostProject) ? '旧本机会话仅可查看历史。' : hostProject ? '会话使用 WSL 主机的原生配置。' : project ? '执行环境由项目决定；项目内会话共用工作区。' : session ? '已有会话的执行环境固定。' : config?.sandbox?.enabled ? '创建项目后，项目内会话共享一个独立沙箱。' : 'Sandbox 尚未配置，请先在服务端配置 Sandbox 连接。'}</small></label>{sandboxMode && <div className="settings-note execution-note">项目内会话共享沙箱和工作区，分别保留对话上下文。新项目不会自动复制本机文件。</div>}<label>{sandboxMode ? 'Sandbox 工作目录' : '工作目录'}<input disabled={Boolean(project)} value={values.workingDirectory} onChange={event => update('workingDirectory', event.target.value)} placeholder="/path/to/project" /><small>{project ? '工作目录由项目固定，所有会话共享此目录。' : sandboxMode ? 'Sandbox 内的绝对路径，Agent 和项目工具在该环境中执行。' : '旧本机会话记录中的工作目录。'}</small></label>
    {(sandboxMode || hostClaude) && <label>权限模式
      <select aria-label="权限模式" value={selectedPermission} disabled={hostPermissionsUnavailable}
        onChange={event => update('permissionMode', normalizePermissionMode(event.target.value, agentKind))}>
        {permissionModes[agentKind].map(mode => <option key={mode} value={mode}
          disabled={olderClaudeSandbox && mode !== 'default' && mode !== 'bypassPermissions'}>{permissionModeLabels[mode]}</option>)}
      </select>
      <small>{hostPermissionsUnavailable ? '更新 WSL Host Connector 后可切换权限模式。'
        : olderClaudeSandbox ? '当前 Sandbox 运行时仅支持跳过权限审批。' : agentKind === 'claude-code'
          ? '从下一轮起应用。默认跳过 Claude 工具权限审批。' : '默认允许在 Sandbox 内完全访问。工作区可写模式仍保护 .git。'}</small>
    </label>}
    {agentKind === 'codex' && <>{!hostProject && <><div className="settings-row"><label>模型<select value={options ? stale ? '' : values.modelEntryId || '' : values.model} onChange={event => {
        if (!options) return update('model', event.target.value);
        const option = options.find(item => item.id === event.target.value);
        if (option) setValues(previous => ({ ...previous, model: option.model, modelEntryId: option.id }));
      }}>{options ? <>
        {(stale || !values.modelEntryId || !options.some(item => item.id === values.modelEntryId)) &&
          <option value={stale ? '' : values.modelEntryId || ''} disabled>{values.model || '请选择模型'}{values.modelEntryId && '（不可用）'}</option>}
        {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </> : <>{!MODEL_OPTIONS.includes(values.model) && <option value={values.model} disabled>{values.model || '默认模型'}</option>}{MODEL_OPTIONS.map(model => <option key={model} value={model}>{model}</option>)}</>}</select></label><label>思考强度<select value={values.modelReasoningEffort} onChange={event => update('modelReasoningEffort', event.target.value as Settings['modelReasoningEffort'])}>{['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(value => <option key={value}>{value}</option>)}</select></label></div><div className="settings-row"><label>协作模式<select aria-label="协作模式" title="先讨论并形成计划，切换普通模式后执行。" value={values.collaborationMode || 'default'} onChange={event => update('collaborationMode', event.target.value as Settings['collaborationMode'])}><option value="default">普通模式</option><option value="plan">计划模式</option></select><small>先讨论并形成计划，切换普通模式后执行。</small></label><label className="network-label">Fast 模式<button className={`toggle ${values.fastMode ? 'enabled' : ''}`} type="button" role="switch" aria-checked={Boolean(values.fastMode)} aria-label="Fast 模式" title="优先处理，可能产生更高费用；取决于模型与渠道支持" onClick={() => update('fastMode', !values.fastMode)}><span /></button><small>优先处理，可能产生更高费用；取决于模型与渠道支持。</small></label></div>{!sandboxMode && <label>沙箱权限<select value={values.sandboxMode} onChange={event => update('sandboxMode', event.target.value as Settings['sandboxMode'])}><option value="read-only">只读 · 阅读和分析代码</option><option value="workspace-write">工作区可写 · 编辑项目并执行命令</option><option value="danger-full-access">完全访问 · 不使用文件系统沙箱</option></select></label>}<div className="settings-row"><label>网页搜索<select value={values.webSearchMode} onChange={event => update('webSearchMode', event.target.value as Settings['webSearchMode'])}><option value="disabled">关闭</option><option value="cached">缓存搜索</option><option value="live">实时搜索</option></select></label>{sandboxMode ? <label className="network-label">命令网络访问<input aria-label="命令网络访问" value={codexCommandNetwork ? '已开启' : '已关闭'} readOnly /></label> : <label className="network-label">命令网络访问<button className={`toggle ${values.networkAccessEnabled ? 'enabled' : ''}`} type="button" role="switch" disabled={values.sandboxMode !== 'workspace-write'} aria-checked={values.networkAccessEnabled} aria-label="命令网络访问" onClick={() => update('networkAccessEnabled', !values.networkAccessEnabled)}><span /></button><small>仅工作区可写沙箱下生效；完全访问模式不限制网络。</small></label>}</div><div className="settings-note">CoCell 原生执行审批策略为 never，原生工具需要审批时会被拒绝。Sandbox 提供独立的用户确认工具：Agent 提交目标、操作内容和影响评估后，等待你在会话卡片中同意或拒绝。该确认依赖 Agent 按规则调用工具，不会自动拦截所有命令。</div></>}</>}</fieldset>{sandboxMode && <div className="sandbox-info"><strong>Sandbox 沙箱</strong>{sandbox ? <><span>状态：{{ starting: '准备中', ready: '可用', paused: '已暂停', unavailable: '不可用', unknown: '状态未知' }[sandbox.status]}</span><span>ID：<code>{sandbox.id}</code></span><span>镜像：<code>{sandbox.template}</code></span><span>版本：<SandboxVersion image={sandbox.image} latestImage={config?.sandbox?.imageIdentity} /></span><span>目录：<code>{sandbox.workingDirectory}</code></span></> : <span>尚无 Sandbox，请在项目管理中重建 · 镜像 {config?.sandbox?.image || '默认'}</span>}</div>}{session?.threadId && <div className="thread-id">Thread <code>{session.threadId}</code></div>}{session?.status === 'running' && <div className="settings-note">任务执行中，完成或停止后可修改设置。</div>}{confirmDelete && <div className="settings-note execution-note" role="alert">{project ? '删除此会话的网页历史。项目沙箱、工作区文件和其他会话会保留。' : '删除此会话的网页历史。'}</div>}{error && <div className="inline-error" role="alert">{error}</div>}</div><footer>{session && session.status !== 'running' && <button className="delete-button" disabled={readOnly || busy} onClick={() => { if (!confirmDelete) { setConfirmDelete(true); return; } setBusy(true); void onDelete().catch(err => setError(message(err))).finally(() => setBusy(false)); }}><Icon name="trash" size={14} />{confirmDelete ? '确认删除会话' : '删除会话'}</button>}<span className="footer-spacer" /><button className="secondary-button" disabled={busy} onClick={onClose}>取消</button><button className="primary-button" disabled={readOnly || busy || localReadOnly || session?.status === 'running' || stale || !values.workingDirectory.trim()} onClick={() => void submit()}>{busy ? '保存中…' : '保存设置'}</button></footer></div></div>;
}

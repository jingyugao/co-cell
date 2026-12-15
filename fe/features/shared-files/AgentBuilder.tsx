import { useCallback, useEffect, useRef, useState } from 'react';
import { parse as parseYaml } from 'yaml';
import type { AgentBuild, AgentBuildDraft, AgentBuilderOptions, AgentDraftSummary } from '../../../protocol/agent-builder';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import { parseAgentfile } from '../../../util/agentfile';
import solProfile from '../../../deploy/box-wrap/codex/sol.config.toml?raw';
import terraProfile from '../../../deploy/box-wrap/codex/terra.config.toml?raw';
import { api, ApiError, errorMessage } from '../../lib/api';
import { Icon } from '../../components/Icon';
import AgentDetails from './AgentDetails';
import './AgentBuilder.css';

const root = '/api/agent-builder';
type FileSelection = { tree: 'builtin'; path: string; content: string }
  | { tree: 'draft'; originalPath?: string; originalContent?: string; path: string; content: string; editPath?: boolean };
type TreeNode = { name: string; path?: string; children: Map<string, TreeNode> };

function fileTree(paths: string[]) {
  const root = new Map<string, TreeNode>();
  for (const path of paths.sort()) {
    let siblings = root;
    const parts = path.split('/');
    for (const [index, name] of parts.entries()) {
      const node = siblings.get(name) ?? { name, children: new Map<string, TreeNode>() };
      if (index === parts.length - 1) node.path = path;
      siblings.set(name, node);
      siblings = node.children;
    }
  }
  return root;
}

function TreeEntries({ nodes, selected, disabled, onSelect }: {
  nodes: Map<string, TreeNode>; selected?: string; disabled: boolean; onSelect: (path: string) => void;
}) {
  return <ul>{[...nodes.values()].map(node => <li key={node.name}>
    {node.path ? <button type="button" title={node.path} aria-label={node.path}
      aria-current={node.path === selected ? 'true' : undefined} disabled={disabled}
      onClick={() => onSelect(node.path!)}>{node.name}</button>
      : <details open><summary>{node.name}</summary>
        <TreeEntries nodes={node.children} selected={selected} disabled={disabled} onSelect={onSelect} />
      </details>}
  </li>)}</ul>;
}

function initialFiles(options?: AgentBuilderOptions) {
  const base = options?.bases[0]?.name;
  const docker = base && options?.dockerBuilds;
  return {
    Agentfile: docker ? 'FROM scratch AS release\nCOPY AGENTS.md /AGENTS.md\n' : base ? `FROM ${base}\n` : '# FROM <Harness>\n',
    'agent.yaml': 'name: 我的 Agent\ndescription: ""\nmodels: {}\n# 通过 models.codex 和 models.claude-code 选择可用模型\nmultiAgent: false\n' +
      (docker ? `build:\n  mode: docker\n  base: ${JSON.stringify(base)}\n` : ''),
    'AGENTS.md': '',
    'codex/sol.config.toml': solProfile,
    'codex/terra.config.toml': terraProfile,
  };
}

// Keep a request ID across retries when the response to build submission is lost.
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export default function AgentBuilder({ onDirtyChange, onReleased, agents, onSaved }: {
  onDirtyChange: (dirty: boolean) => void;
  onReleased: () => void;
  agents: AgentProfile[];
  onSaved: (agent: AgentProfile) => void;
}) {
  const [selected, setSelected] = useState<string | null>('default');
  const agent = selected !== null ? agents.find(item => item.id === selected) ?? agents[0] : undefined;
  const [builder, setOptions] = useState<AgentBuilderOptions | Pick<AgentBuilderOptions, 'models'>>();
  const options = builder && 'bases' in builder ? builder : undefined;
  const [drafts, setDrafts] = useState<AgentDraftSummary[]>([]);
  const [draft, setDraft] = useState<AgentBuildDraft>();
  const [builtin, setBuiltin] = useState<string[]>([]);
  const [selection, setSelection] = useState<FileSelection>();
  const [builds, setBuilds] = useState<AgentBuild[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const pendingBuilds = useRef(new Map<string, string>());
  const files: Record<string, string> = draft?.files ?? initialFiles(options);
  const dirty = selection?.tree === 'draft' && (selection.originalPath
    ? selection.originalPath !== selection.path || selection.content !== selection.originalContent
    : Boolean(selection.path || selection.content));

  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    const fail = (reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); };
    // A save can finish before this initial request. Keep its newer model selection.
    void api<AgentBuilderOptions>(root + '/options', { signal }).then(data => setOptions(current => ({ ...data, ...current })), fail);
    void api<AgentDraftSummary[]>(root + '/drafts', { signal }).then(setDrafts, fail);
    void api<{ paths: string[] }>(root + '/builtin', { signal }).then(result => setBuiltin(result.paths), fail);
    return () => controller.abort();
  }, []);
  const refreshBuilds = useCallback(async (id: string, signal: AbortSignal) => {
    const result = await api<AgentBuild[]>(`${root}/drafts/${id}/builds`, { signal });
    if (!signal.aborted) setBuilds(previous => {
      const ids = new Set(result.map(item => item.id));
      return [...previous.filter(item => item.draftId === id && !ids.has(item.id)), ...result];
    });
  }, []);
  useEffect(() => {
    if (!draft) return;
    const controller = new AbortController();
    void refreshBuilds(draft.id, AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])).catch(reason => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [draft?.id, refreshBuilds]);
  const active = builds.find(build => build.status === 'queued' || build.status === 'running');
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      void api<AgentBuild>(`${root}/builds/${active.id}`, { signal }).then(next => {
        if (controller.signal.aborted) return;
        setBuilds(previous => previous.map(item => item.id === next.id ? next : item));
        if (next.status === 'succeeded') onReleased();
      }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); }).finally(() => { pending = false; });
    }, 1500);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [active, onReleased]);

  function discard() { return !dirty || window.confirm('放弃未保存的修改？'); }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setConflict(false); setNotice('');
    try { await action(); }
    catch (reason) { setError(errorMessage(reason)); setConflict(reason instanceof ApiError && reason.status === 409); }
    finally { setBusy(false); }
  }
  function selectDraftFile(path: string, contents = files) {
    setSelection({ tree: 'draft', originalPath: path, originalContent: contents[path], path, content: contents[path] });
  }
  function openDraft(id?: string) {
    if (!discard()) return;
    void run(async () => {
      const next = id ? await api<AgentBuildDraft>(`${root}/drafts/${id}`, { signal: AbortSignal.timeout(25_000) }) : undefined;
      setSelected(null);
      setDraft(next);
      if (id !== draft?.id) setBuilds([]);
      setSelection(undefined);
    });
  }
  function openBuiltin(path: string) {
    if (!discard()) return;
    void run(async () => {
      const file = await api<{ path: string; content: string }>(`${root}/builtin/content?path=${encodeURIComponent(path)}`,
        { signal: AbortSignal.timeout(20_000) });
      setSelection({ tree: 'builtin', ...file });
    });
  }
  function storeDraft(next: AgentBuildDraft) {
    setDraft(next);
    const { id, version, name } = next;
    setDrafts(previous => previous.some(entry => entry.id === id)
      ? previous.map(entry => entry.id === id ? { id, version, name } : entry)
      : [...previous, { id, version, name }]);
  }
  async function saveFiles(next: Record<string, string>, path?: string) {
    const saved = await api<AgentBuildDraft>(draft ? `${root}/drafts/${draft.id}` : root + '/drafts', {
      method: draft ? 'PUT' : 'POST', body: JSON.stringify({ files: next, ...(draft && { expectedVersion: draft.version }) }),
      signal: AbortSignal.timeout(30_000),
    });
    storeDraft(saved);
    if (path) selectDraftFile(path, saved.files);
    else setSelection(undefined);
    setNotice('草稿已保存');
  }
  function saveSelected() {
    if (selection?.tree !== 'draft') return;
    const { path, originalPath, content } = selection;
    if (!path) return;
    if (path !== originalPath && Object.hasOwn(files, path)) { setError('文件已存在'); return; }
    const next = { ...files, [path]: content };
    if (originalPath && originalPath !== path) delete next[originalPath];
    void run(() => saveFiles(next, path));
  }
  function deleteSelected() {
    if (selection?.tree !== 'draft' || !selection.originalPath || !window.confirm(`删除 ${selection.originalPath}？`)) return;
    const next = { ...files };
    delete next[selection.originalPath];
    void run(() => saveFiles(next));
  }
  function importProfile(id: string) {
    if (!discard()) return;
    void run(async () => {
      const next = await api<AgentBuildDraft>(`${root}/drafts/import-profile/${encodeURIComponent(id)}`, {
        method: 'POST', signal: AbortSignal.timeout(30_000),
      });
      storeDraft(next);
      setBuilds([]);
      selectDraftFile('agent.yaml', next.files);
      setSelected(null);
      setNotice('已复制到草稿，请核对 agent.yaml 和构建文件');
    });
  }
  function build() {
    if (!draft || dirty) return;
    void run(async () => {
      const key = `cocell-agent-build:${draft.id}:${draft.version}`;
      let token = pendingBuilds.current.get(key);
      try { token ??= sessionStorage.getItem(key) ?? undefined; } catch { /* Keep the in-memory key. */ }
      token ??= requestId();
      pendingBuilds.current.set(key, token);
      try { sessionStorage.setItem(key, token); } catch { /* Keep the in-memory key. */ }
      const next = await api<AgentBuild>(`${root}/drafts/${draft.id}/builds`, {
        method: 'POST', headers: { 'Idempotency-Key': token }, body: JSON.stringify({ expectedVersion: draft.version }),
        signal: AbortSignal.timeout(30_000),
      });
      pendingBuilds.current.delete(key);
      try { sessionStorage.removeItem(key); } catch { /* The accepted job is already in state. */ }
      setBuilds(previous => [next, ...previous.filter(item => item.id !== next.id)]);
      if (next.status === 'succeeded') onReleased();
    });
  }
  let agentfileError = '';
  if (draft) {
    try {
      const docker = parseYaml(files['agent.yaml'] ?? '', { maxAliasCount: 0 })?.build?.mode === 'docker';
      if (docker) {
        if (!options?.dockerBuilds) throw new Error('Docker 构建 Worker 或 Release OSS 尚未配置');
        if (!files.Agentfile?.trim()) throw new Error('Docker 构建需要 Draft 根目录的 Agentfile');
      } else parseAgentfile(files.Agentfile ?? '');
    }
    catch (reason) { agentfileError = errorMessage(reason); }
  }
  const canSave = !busy && options?.draftStorageConfigured === true;
  const current = selection?.tree === 'draft' ? selection : undefined;

  return <div className="agent-workspace">
    <aside className="agent-list">
      <section aria-label="可用 Agent">
        <h2>可用 Agent</h2>
        {agents.map(item => <button key={item.id} aria-current={item.id === agent?.id} disabled={busy} onClick={() => {
          if (!discard()) return;
          setSelection(undefined); setSelected(item.id); setError(''); setNotice('');
        }}>
          <Icon name={item.release ? 'pin' : 'code'} />
          <span>{item.name}<small>{item.release ? '固定版 · ' + item.release.digest.slice(7, 15) :
            item.centralDefaultsEnabled ? '可改偏好' : '运行配置'}</small></span>
        </button>)}
      </section>
      <section aria-label="构建草稿">
        <h2>构建草稿</h2>
        <button disabled={busy} aria-current={selected === null && !draft} onClick={() => openDraft()}><Icon name="plus" />新建草稿</button>
        {drafts.map(item => <button key={item.id} disabled={busy} aria-current={selected === null && draft?.id === item.id}
          onClick={() => openDraft(item.id)}><Icon name="form" />{item.name}</button>)}
      </section>
    </aside>
    <div className="agent-builder">
    {error && <p className="agent-error" role="alert">{error} {conflict && draft && !agent &&
      <button className="secondary-button" type="button" disabled={busy} onClick={() => openDraft(draft.id)}>重新加载草稿</button>}</p>}
    {notice && <p className="agent-notice" role="status">{notice}</p>}
    {options && !options.draftStorageConfigured && <p className="agent-note" role="status">草稿 OSS 尚未配置，复制和文件保存暂不可用。</p>}
    {agent ? <AgentDetails key={agent.id} agent={agent} busy={busy} run={run}
      canCopy={canSave} onCopy={() => importProfile(agent.id)}
      onSaved={updated => {
        onSaved(updated);
        if (updated.id === 'default' && updated.harnesses) {
          const models = Object.fromEntries(Object.entries(updated.harnesses).map(([kind, entry]) => [kind, entry.models ?? [entry.model]]));
          setOptions(current => ({ ...current, models }));
        }
        setNotice(`「${updated.name}」的配置已保存`);
      }} /> :
    selected !== null ? <p className="agent-note">请选择 Agent 或新建草稿。</p> : <>
    <div className="agent-section-heading">
      <h1>{draft?.name ?? '新建草稿'}</h1>
      {!draft && !dirty && <button className="secondary-button" disabled={!canSave} onClick={() => void run(() => saveFiles(files))}>保存草稿</button>}
    </div>
    <p className="agent-note">通过 agent.yaml 为每个引擎固定一个模型。</p>
    <div className="agent-files-layout">
      <aside className="agent-panel agent-file-trees">
        <section className="agent-tree" aria-label="CoCell 内置">
          <h2>CoCell 内置 <span>只读</span></h2>
          <TreeEntries nodes={fileTree(builtin)} disabled={busy} selected={selection?.tree === 'builtin' ? selection.path : undefined} onSelect={openBuiltin} />
        </section>
        <section className="agent-tree" aria-label="我的文件">
          <div className="agent-section-heading"><h2>我的文件</h2>
            <button type="button" className="secondary-button" disabled={!canSave} onClick={() => {
              if (discard()) setSelection({ tree: 'draft', editPath: true, path: '', content: '' });
            }}>新建文件</button></div>
          <TreeEntries nodes={fileTree(Object.keys(files))} disabled={busy} selected={current?.originalPath}
            onSelect={path => { if (discard()) selectDraftFile(path); }} />
        </section>
      </aside>
      <section className="agent-panel agent-file-editor" aria-label="文件编辑器">
        {selection ? <>
          <h2>{selection.tree === 'builtin' ? selection.path : current?.originalPath || '新建文件'}</h2>
          {current?.editPath && <label>文件路径
            <input value={current.path} disabled={busy} placeholder="skills/example/SKILL.md"
              onChange={event => setSelection({ ...current, path: event.target.value })} />
            {!current.originalPath && <small className="agent-note">
              可用路径包括 codex/config.toml、claude/settings.json、skills/、plugins/ 和 hooks/。
            </small>}
          </label>}
          <label>文件内容
            <textarea className="agent-file-content" spellCheck={false} value={selection.content} readOnly={!current || busy}
              onChange={event => { if (current) setSelection({ ...current, content: event.target.value }); }} />
          </label>
          {current && <div className="agent-actions">
            <button type="button" className="primary-button" disabled={!canSave || !dirty || !current.path} onClick={saveSelected}>
              {current.originalPath ? '保存文件' : '创建文件'}
            </button>
            {current.originalPath && <>
              <button type="button" className="secondary-button" disabled={!canSave || current.editPath}
                onClick={() => setSelection({ ...current, editPath: true })}>重命名</button>
              <button type="button" className="secondary-button" disabled={!canSave} onClick={deleteSelected}>删除文件</button>
            </>}
          </div>}
        </> : <p className="agent-note">选择文件查看内容。</p>}
      </section>
    </div>
    <section className="agent-panel agent-builds" aria-label="Agent 构建">
      <div className="agent-section-heading"><h2>Agent 构建</h2>
        <div className="agent-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void run(async () => {
            setOptions(await api<AgentBuilderOptions>(root + '/options', { signal: AbortSignal.timeout(20_000) }));
          })}>刷新构建服务状态</button>
          {active && <button type="button" className="secondary-button" disabled={busy} onClick={() => void run(async () => {
            const next = await api<AgentBuild>(`${root}/builds/${active.id}/cancel`, {
              method: 'POST', signal: AbortSignal.timeout(20_000),
            });
            setBuilds(previous => previous.map(item => item.id === next.id ? next : item));
          })}>取消构建</button>}
          <button type="button" className="primary-button" disabled={busy || dirty || !draft || Boolean(active) ||
            !options?.configured || !options.fileDrafts || Boolean(agentfileError)} onClick={build}>构建并验证</button>
        </div>
      </div>
      {options && (!options.configured || !options.fileDrafts) && <p className="agent-note">支持文件草稿的构建服务尚未连接。</p>}
      {agentfileError && <p className="agent-note">{agentfileError}</p>}
      {options && <details>
        <summary>可用 Harness、模型与 Marketplace</summary>
        <ul className="agent-options">
          {options.bases.map(base => <li key={base.name}><code>{base.name}</code> · <code>{base.digest}</code></li>)}
          {Object.entries(options.models).map(([kind, models]) => <li key={kind}>{kind} · {models.join('、')}</li>)}
          {options.marketplaces.length > 0 && <li>Marketplace · {options.marketplaces.join('、')}</li>}
        </ul>
      </details>}
      {builds.map(item => <article key={item.id}>
        <div className="agent-section-heading"><strong>{new Date(item.createdAt).toLocaleString()}</strong>
          <span>{({ queued: '排队中', running: '构建中', failed: '失败', succeeded: '已完成', cancelled: '已取消' } as const)[item.status]}</span></div>
        {item.error && <p role="alert">{item.error}</p>}
        <pre aria-label="构建日志">{item.logs.join('\n') || '等待日志…'}</pre>
        {item.release && <a href={`/api/agents/${item.release.id}/release`} target="_blank" rel="noreferrer">Release {item.release.digest}</a>}
      </article>)}
    </section>
    </>}
    </div>
  </div>;
}

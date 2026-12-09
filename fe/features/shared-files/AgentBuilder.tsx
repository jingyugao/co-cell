import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBuild, AgentBuildDraft, AgentBuilderOptions, AgentDraftInput, AgentStep } from '../../../protocol/agent-builder';
import { parseAgentfile, renderAgentfile } from '../../../util/agentfile';
import { api, errorMessage } from '../../lib/api';
import './AgentBuilder.css';

const root = '/api/agent-builder';
const emptyInput: AgentDraftInput = { name: '', description: '', agentfile: '', files: {}, models: {}, multiAgent: false };
const inputOf = ({ name, description, agentfile, files, models, multiAgent }: AgentDraftInput): AgentDraftInput =>
  ({ name, description, agentfile, files, models, multiAgent });
const snapshot = (input: AgentDraftInput) => JSON.stringify(inputOf(input));
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export default function AgentBuilder({ onBack, onDirtyChange, onReleased }: {
  onBack: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onReleased: () => void;
}) {
  const [options, setOptions] = useState<AgentBuilderOptions>();
  const optionsRef = useRef<AgentBuilderOptions | undefined>(undefined);
  const [loadingOptions, setLoadingOptions] = useState(true);
  const [drafts, setDrafts] = useState<AgentBuildDraft[]>([]);
  const [draft, setDraft] = useState<AgentBuildDraft>();
  const [input, setInput] = useState<AgentDraftInput>(emptyInput);
  const [saved, setSaved] = useState(snapshot(emptyInput));
  const [builds, setBuilds] = useState<AgentBuild[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [visualSteps, setVisualSteps] = useState<AgentStep[]>([]);
  const [visualError, setVisualError] = useState('');
  const pendingBuilds = useRef(new Map<string, string>());
  const pendingModels = useRef(new Set<'codex' | 'claude-code'>());
  const mayInitializeAgentfile = useRef(true);
  const dirty = snapshot(input) !== saved || Boolean(visualError);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const applyOptions = useCallback((next: AgentBuilderOptions) => {
    optionsRef.current = next;
    setOptions(next);
    const defaultAgentfile = mayInitializeAgentfile.current && next.bases[0]
      ? renderAgentfile(next.bases[0].name, []) : undefined;
    const defaults = [...pendingModels.current];
    pendingModels.current.clear();
    setInput(previous => {
      const models = { ...previous.models };
      for (const kind of defaults) {
        if (models[kind] === '' && next.models[kind]?.[0]) models[kind] = next.models[kind]![0];
      }
      return { ...previous, models, agentfile: previous.agentfile || defaultAgentfile || previous.agentfile };
    });
    if (defaultAgentfile) setSaved(previous => previous === snapshot(emptyInput)
      ? snapshot({ ...emptyInput, agentfile: defaultAgentfile }) : previous);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api<AgentBuilderOptions>(`${root}/options`, { signal: controller.signal }),
      api<AgentBuildDraft[]>(`${root}/drafts`, { signal: controller.signal }),
    ]).then(([nextOptions, nextDrafts]) => {
      applyOptions(nextOptions);
      setDrafts(nextDrafts);
    }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoadingOptions(false); });
    return () => controller.abort();
  }, [applyOptions]);
  const refreshBuilds = useCallback(async (id: string, signal?: AbortSignal) => {
    const result = await api<AgentBuild[]>(`${root}/drafts/${encodeURIComponent(id)}/builds`, { signal });
    if (!signal?.aborted) setBuilds(previous => {
      const ids = new Set(result.map(item => item.id));
      return [...previous.filter(item => item.draftId === id && !ids.has(item.id)), ...result];
    });
  }, []);
  useEffect(() => {
    if (!draft) { setBuilds([]); return; }
    const controller = new AbortController();
    void refreshBuilds(draft.id, controller.signal).catch(reason => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    });
    return () => controller.abort();
  }, [draft?.id, refreshBuilds]);
  useEffect(() => {
    const active = builds.find(build => build.status === 'queued' || build.status === 'running');
    if (!active) return;
    const controller = new AbortController();
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void api<AgentBuild>(`${root}/builds/${encodeURIComponent(active.id)}`, { signal: controller.signal }).then(next => {
        setBuilds(previous => previous.map(item => item.id === next.id ? next : item));
        if (next.status === 'succeeded') onReleased();
      }).catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); }).finally(() => { pending = false; });
    }, 1500);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [builds, onReleased]);

  function discard() { return !dirty || window.confirm('放弃未保存的修改？'); }
  async function refreshOptions() {
    setBusy(true); setError('');
    try {
      const next = await api<AgentBuilderOptions>(`${root}/options`, { signal: AbortSignal.timeout(20_000) });
      applyOptions(next);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  function select(next?: AgentBuildDraft) {
    if (busy || !discard()) return;
    const value = next ? inputOf(next) : { ...emptyInput, agentfile: options?.bases[0] ? renderAgentfile(options.bases[0].name, []) : '' };
    mayInitializeAgentfile.current = !next?.agentfile;
    pendingModels.current.clear();
    setDraft(next); setInput(value); setSaved(snapshot(value)); setBuilds([]); setError(''); setNotice('');
    try { setVisualSteps(value.agentfile ? parseAgentfile(value.agentfile).steps : []); } catch { setVisualSteps([]); }
    setVisualError('');
  }
  async function save() {
    const body = draft ? { ...input, expectedVersion: draft.version } : input;
    const result = await api<AgentBuildDraft>(draft ? `${root}/drafts/${encodeURIComponent(draft.id)}` : `${root}/drafts`, {
      method: draft ? 'PUT' : 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    setDraft(result); setInput(inputOf(result)); setSaved(snapshot(result));
    setDrafts(previous => previous.some(item => item.id === result.id)
      ? previous.map(item => item.id === result.id ? result : item) : [...previous, result]);
    return result;
  }
  async function run(action: 'save' | 'build') {
    setBusy(true); setError(''); setNotice('');
    try {
      const current = !draft || dirty ? await save() : draft;
      if (action === 'save') { setNotice('草稿已保存。'); return; }
      const pendingKey = `cocell-agent-build:${current.id}:${current.version}`;
      let token = pendingBuilds.current.get(pendingKey);
      try { token ??= sessionStorage.getItem(pendingKey) ?? undefined; } catch { /* Keep the in-memory key. */ }
      token ??= requestId();
      pendingBuilds.current.set(pendingKey, token);
      try { sessionStorage.setItem(pendingKey, token); } catch { /* Keep the in-memory key. */ }
      const build = await api<AgentBuild>(`${root}/drafts/${encodeURIComponent(current.id)}/builds`, {
        method: 'POST', headers: { 'Idempotency-Key': token }, body: JSON.stringify({ expectedVersion: current.version }), signal: AbortSignal.timeout(30_000),
      });
      pendingBuilds.current.delete(pendingKey);
      try { sessionStorage.removeItem(pendingKey); } catch { /* The accepted job is already in state. */ }
      setBuilds(previous => [build, ...previous.filter(item => item.id !== build.id)]);
      if (build.status === 'succeeded') onReleased();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  let parsed: ReturnType<typeof parseAgentfile> | undefined;
  let parseError = '';
  try { if (input.agentfile) parsed = parseAgentfile(input.agentfile); }
  catch (reason) { parseError = errorMessage(reason); }
  const changeSteps = (steps: AgentStep[]) => {
    if (!parsed) return;
    setVisualSteps(steps);
    try {
      const agentfile = renderAgentfile(parsed.base, steps);
      setInput(previous => ({ ...previous, agentfile }));
      setVisualError('');
    } catch {
      setVisualError('请完成构建步骤的来源。Plugin 格式为 name@marketplace。');
    }
  };
  const changeStep = (index: number, change: Partial<AgentStep>) => {
    if (parsed) changeSteps(visualSteps.map((step, i) => i === index ? { ...step, ...change } : step));
  };
  const moveStep = (index: number, offset: number) => {
    if (!parsed) return;
    const steps = [...visualSteps];
    const target = index + offset;
    if (target < 0 || target >= steps.length) return;
    [steps[index], steps[target]] = [steps[target], steps[index]];
    changeSteps(steps);
  };
  const model = (kind: 'codex' | 'claude-code', value?: string) => {
    pendingModels.current.delete(kind);
    setInput(previous => {
      const models = { ...previous.models };
      if (value === undefined) delete models[kind]; else models[kind] = value;
      return { ...previous, models };
    });
  };
  const active = builds.some(build => build.status === 'queued' || build.status === 'running');
  const missingModel = Object.values(input.models).some(value => !value?.trim());
  const buildProblem = !Object.keys(input.models).length ? '请至少启用一个执行引擎。'
    : missingModel ? '请为启用的执行引擎选择模型。'
    : input.multiAgent && !input.models.codex ? '多 Agent 需要启用 Codex。'
    : parsed?.steps.some(step => step.kind === 'plugin') && !input.models['claude-code'] ? 'Plugin 需要启用 Claude Code。'
    : undefined;

  return <div className="agent-builder">
    <div className="agent-mode-heading"><h2>Agent 构建</h2><button className="secondary-button" onClick={() => { if (discard()) onBack(); }} disabled={busy}>返回 Agent 管理</button></div>
    {error && <div className="shared-files-error" role="alert">{error}</div>}
    {notice && <p className="shared-files-message" role="status">{notice}</p>}
    {options && !options.configured && <div className="shared-files-error" role="status">构建服务尚未配置。可以先保存草稿。 <button className="secondary-button" type="button" disabled={busy} onClick={() => void refreshOptions()}>刷新构建服务状态</button></div>}
    <div className="agent-builder-layout">
      <aside className="agent-panel agent-builder-drafts"><div className="agent-section-heading"><h3>草稿</h3><button type="button" className="secondary-button" disabled={busy} onClick={() => select()}>新建</button></div>
        <ul>{drafts.map(item => <li key={item.id}><button type="button" aria-current={item.id === draft?.id ? 'true' : undefined} onClick={() => select(item)} disabled={busy}>{item.name || '未命名草稿'}</button></li>)}</ul>
      </aside>
      <div className="agent-panel agent-config-form agent-builder-form">
        <fieldset className="agent-builder-editable" disabled={busy}>
        <label>Agent 名称<input value={input.name} maxLength={100} onChange={event => { const name = event.target.value; setInput(previous => ({ ...previous, name })); }} /></label>
        <label>描述<input value={input.description} maxLength={500} onChange={event => { const description = event.target.value; setInput(previous => ({ ...previous, description })); }} /></label>
        <label>基础 Harness<select value={parsed?.base ?? ''} disabled={!parsed || Boolean(visualError)} onChange={event => { const agentfile = renderAgentfile(event.target.value, parsed?.steps ?? []); setInput(previous => ({ ...previous, agentfile })); }}>
          {!parsed && <option value="">请选择或修正 Agentfile</option>}
          {parsed && !options?.bases.some(base => base.name === parsed?.base) && <option value={parsed.base}>{parsed.base}</option>}
          {options?.bases.map(base => <option key={base.name} value={base.name}>{base.name} · {base.digest.slice(0, 19)}</option>)}
        </select></label>
        <fieldset><legend>执行引擎</legend>{(['codex', 'claude-code'] as const).map(kind => <div className="agent-builder-engine" key={kind}>
          <label><input type="checkbox" checked={kind in input.models} onChange={event => {
            const enabled = event.target.checked;
            model(kind, enabled ? optionsRef.current?.models[kind]?.[0] ?? '' : undefined);
            if (enabled && !optionsRef.current) pendingModels.current.add(kind);
          }} />{kind === 'codex' ? 'Codex' : 'Claude Code'}</label>
          {kind in input.models && <label>模型<input list={`builder-model-${kind}`} value={input.models[kind] ?? ''} onChange={event => model(kind, event.target.value)} /><datalist id={`builder-model-${kind}`}>{options?.models[kind]?.map(entry => <option key={entry} value={entry} />)}</datalist></label>}
        </div>)}</fieldset>
        <label className="agent-builder-check"><input type="checkbox" checked={input.multiAgent} onChange={event => { const multiAgent = event.target.checked; setInput(previous => ({ ...previous, multiAgent })); }} />启用多 Agent</label>
        <section className="agent-builder-steps"><h3>构建步骤</h3>
          {parseError && <p className="shared-files-error" role="alert">Agentfile 无法解析：{parseError}</p>}
          {visualError && <p className="shared-files-error" role="alert">{visualError}</p>}
          {parsed && visualSteps.map((step, index) => <div className="agent-builder-step" key={index}>
            <label>类型<select value={step.kind} onChange={event => changeStep(index, { kind: event.target.value as AgentStep['kind'], source: '', op: event.target.value === 'instructions' ? 'COPY' : undefined })}><option value="plugin">Plugin</option><option value="skill">Skill</option><option value="instructions">指令</option></select></label>
            {step.kind === 'instructions' && <label>操作<select value={step.op ?? 'COPY'} onChange={event => changeStep(index, { op: event.target.value as 'ADD' | 'COPY' })}><option>COPY</option><option>ADD</option></select></label>}
            <label>来源<input value={step.source} placeholder={step.kind === 'plugin' ? 'name@marketplace' : step.kind === 'skill' ? 'catalog:id、github:…、gitlab:… 或 oss://…' : 'AGENTS.md 或 oss://…'} onChange={event => changeStep(index, { source: event.target.value })} /></label>
            <div className="agent-actions"><button type="button" className="secondary-button" disabled={index === 0} onClick={() => moveStep(index, -1)}>上移</button><button type="button" className="secondary-button" disabled={index === visualSteps.length - 1} onClick={() => moveStep(index, 1)}>下移</button><button type="button" className="secondary-button" onClick={() => changeSteps(visualSteps.filter((_, i) => i !== index))}>移除</button></div>
          </div>)}
          <div className="agent-actions">{(['plugin', 'skill', 'instructions'] as const).map(kind => <button type="button" className="secondary-button" disabled={!parsed} key={kind} onClick={() => changeSteps([...visualSteps, { kind, source: '', ...(kind === 'instructions' ? { op: 'COPY' } : {}) }])}>添加 {kind === 'plugin' ? 'Plugin' : kind === 'skill' ? 'Skill' : '指令'}</button>)}</div>
          {options?.marketplaces.length ? <p className="agent-note">可用 Marketplace：{options.marketplaces.join('、')}</p> : null}
          <p className="agent-note">Skill 来源示例：catalog:ID、github:owner/repo#ref:path、gitlab:group/subgroup/repo#ref:path 或 oss://bucket/path.zip</p>
        </section>
        <section className="agent-builder-files"><h3>构建文件</h3><label>AGENTS.md<textarea rows={8} value={input.files['AGENTS.md'] ?? ''} onChange={event => { const content = event.target.value; setInput(previous => ({ ...previous, files: { ...previous.files, 'AGENTS.md': content } })); }} /></label><label>上传 AGENTS.md<input type="file" accept=".md,text/markdown,text/plain" onChange={event => { const file = event.target.files?.[0]; if (file) void file.text().then(content => setInput(previous => ({ ...previous, files: { ...previous.files, 'AGENTS.md': content } }))).catch(reason => setError(errorMessage(reason))); event.target.value = ''; }} /></label></section>
        <details><summary>Agentfile 高级编辑</summary><label>Agentfile<textarea className="agent-builder-code" rows={8} value={input.agentfile} onChange={event => {
          const agentfile = event.target.value;
          mayInitializeAgentfile.current = false;
          setInput(previous => ({ ...previous, agentfile }));
          try { setVisualSteps(parseAgentfile(agentfile).steps); setVisualError(''); } catch { /* Keep the text until it parses. */ }
        }} spellCheck={false} /></label></details>
        {buildProblem && <p className="agent-note">{buildProblem}</p>}
        <div className="agent-actions"><button type="button" className="secondary-button" disabled={busy || loadingOptions || !input.name.trim() || Boolean(visualError) || missingModel} onClick={() => void run('save')}>保存草稿</button><button type="button" className="primary-button" disabled={busy || active || !options?.configured || !input.name.trim() || !parsed || Boolean(visualError) || Boolean(buildProblem)} onClick={() => void run('build')}>构建并验证</button>{dirty && <span className="agent-note">有未保存的修改</span>}</div>
        </fieldset>
        <section className="agent-builder-builds"><h3>构建记录</h3>{builds.length === 0 && <p className="agent-note">暂无构建记录。</p>}{builds.map(build => <article key={build.id}>
          <div className="agent-section-heading"><strong>{new Date(build.createdAt).toLocaleString()}</strong><span>{({ queued: '排队中', running: '构建中', failed: '失败', succeeded: '已完成' } as const)[build.status]}</span></div>
          {build.error && <p role="alert">{build.error}</p>}<pre aria-label="构建日志">{build.logs.join('\n') || '等待日志…'}</pre>
          {build.release && <div className="agent-builder-release"><h4>Release</h4><p>Digest <code>{build.release.digest}</code></p><p>Harness <code>{build.release.harnessRevision}</code></p>{build.release.pins.map((pin, index) => <p key={index}>{pin.kind} · {pin.source} {pin.version && `· ${pin.version}`} · <code>{pin.digest}</code></p>)}</div>}
        </article>)}</section>
      </div>
    </div>
  </div>;
}

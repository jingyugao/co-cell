import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentProfile } from '../../../protocol/agent-profile-types';
import type { SkillDetail, SkillSource, SkillSummary } from '../../../protocol/skill-types';
import { Icon } from '../../components/Icon';
import { api, ApiError, errorMessage } from '../../lib/api';
import { readRoute } from '../../lib/navigation';
import SkillImportForm from './SkillImportForm';
import SkillPackageEditor, { SkillTextFileEditor, type LocalSkillInput, type SkillTextFile } from './SkillPackageEditor';
import './SkillsPage.css';

const base = '/api/skills';
const skillPath = (id: string) => `${base}/${encodeURIComponent(id)}`;
const sourceLabels: Record<SkillSource['kind'], string> = { local: '本地', github: 'GitHub', builtin: 'CoCell 内置' };
const shortRevision = (revision: string) => revision.slice(0, 8);

function fileContentPath(skill: SkillSummary, path: string) {
  return `${skillPath(skill.id)}/files/content?${new URLSearchParams({ path, revision: skill.revision })}`;
}

function write<T>(path: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: object, signal: AbortSignal) {
  return api<T>(path, { method, body: JSON.stringify(body), signal });
}

function useSkillRead<T>(path: string, refresh = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    void api<T>(path, { signal }).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(reason => {
      if (controller.signal.aborted) return;
      setError(signal.aborted ? new Error('读取超时，请重试。')
        : reason instanceof Error ? reason : new Error(errorMessage(reason)));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [path, refresh]);
  return { data, setData, error, loading };
}

type Draft =
  | { kind: 'local'; skill?: SkillDetail }
  | { kind: 'file'; skill: SkillDetail; file?: SkillTextFile }
  | { kind: 'github' | 'zip'; skill?: SkillSummary };
type MutationResult = SkillSummary | { deletedId: string };
type MutationOperation = (signal: AbortSignal) => Promise<MutationResult>;
type Mutation = (operation: MutationOperation) => void;
type Agents = Pick<AgentProfile, 'id' | 'name' | 'skills' | 'coCellSkillEnabled'>[];
type SkillSelection = { id?: string; edit?: boolean; linked?: boolean };

function skillLinkSelection(hashSearch = readRoute().hashSearch): SkillSelection {
  const params = new URLSearchParams(hashSearch);
  const id = params.get('skill');
  return id ? { id, edit: params.get('edit') === '1', linked: true } : {};
}

export default function SkillsPage({ onMenu }: { onMenu: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const library = useSkillRead<SkillSummary[]>(base, refresh);
  const agents = useSkillRead<Agents>('/api/agents', refresh);
  const [selection, setSelection] = useState(skillLinkSelection);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [mutationError, setMutationError] = useState('');
  const [notice, setNotice] = useState('');
  const mutationPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const selected = library.data?.find(item => item.id === selection.id) ?? (selection.linked ? undefined : library.data?.[0]);
  const visible = library.data?.filter(item => matchesSkill(item, query)) ?? [];
  const catalogBusy = library.loading || busy;
  const canOpenDraft = !catalogBusy && !draft;

  useEffect(() => {
    function followSkillLink() {
      const route = readRoute();
      if (route.page !== 'skills') return;
      setSelection(skillLinkSelection(route.hashSearch));
      setQuery('');
      if (!draft && !busy) {
        setMutationError('');
        setNotice('');
      }
    }
    window.addEventListener('hashchange', followSkillLink);
    return () => window.removeEventListener('hashchange', followSkillLink);
  }, [draft, busy]);

  const openDraft = useCallback((next: Draft) => {
    setSelection(current => current.edit ? { ...current, edit: false } : current);
    setDraft(next);
    setMutationError('');
    setNotice('');
  }, []);

  function closeDraft() {
    setDraft(undefined);
    setMutationError('');
  }

  async function mutate(operation: MutationOperation) {
    if (mutationPending.current) return;
    mutationPending.current = true;
    setBusy(true);
    setMutationError('');
    setNotice('');
    const signal = AbortSignal.timeout(120_000);
    try {
      const result = await operation(signal);
      if ('deletedId' in result) {
        library.setData(current => current?.filter(item => item.id !== result.deletedId));
        setSelection({});
        setNotice('已删除 Skill。');
      } else {
        library.setData(previous => {
          const current = previous ?? [];
          return current.some(item => item.id === result.id)
            ? current.map(item => item.id === result.id ? result : item)
            : [...current, result];
        });
        setSelection({ id: result.id });
        setQuery(current => matchesSkill(result, current) ? current : '');
        setNotice('已保存 Skill。');
      }
      setDraft(undefined);
    } catch (reason) {
      setMutationError(signal.aborted ? '请求超时，结果尚未确认。' : errorMessage(reason));
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  }

  function saveSkill(input: LocalSkillInput, skill?: SkillSummary) {
    void mutate(signal => skill
      ? write<SkillSummary>(skillPath(skill.id), 'PATCH', { ...input, expectedRevision: skill.revision }, signal)
      : write<SkillSummary>(base, 'POST', input, signal));
  }

  return <main className="main-pane skills-page">
    <header className="topbar">
      <button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}><Icon name="menu" /></button>
      <div className="breadcrumbs"><span>系统管理</span><span className="slash">/</span><strong>Skill</strong></div>
      <button className="secondary-button" disabled={!canOpenDraft || agents.loading} onClick={() => {
        setRefresh(value => value + 1);
        setMutationError('');
        setNotice('');
      }}>刷新</button>
    </header>
    <div className="skills-scroll">
      <div className="skills-heading">
        <h1>Skill 管理</h1>
        <div className="skill-actions">
          <button className="primary-button" disabled={!canOpenDraft} onClick={() => openDraft({ kind: 'local' })}>新建 Skill</button>
          <button className="secondary-button" disabled={!canOpenDraft} onClick={() => openDraft({ kind: 'github' })}>从 GitHub 导入</button>
          <button className="secondary-button" disabled={!canOpenDraft} onClick={() => openDraft({ kind: 'zip' })}>从 ZIP 导入</button>
        </div>
      </div>
      <div className={draft ? 'skills-layout skills-layout-editing' : 'skills-layout'}>
        <section className="skill-panel skill-list" aria-label="Skill 列表">
          <input type="search" aria-label="搜索 Skill" placeholder="搜索名称或描述" value={query}
            onChange={event => setQuery(event.target.value)} />
          {library.loading && <p role="status" className="skill-note">正在读取 Skill 列表…</p>}
          {library.error && <p role="alert" className="skill-error">{library.error.message}</p>}
          <ul>
            {visible.map(item => <li key={item.id}>
              <button aria-label={item.name} aria-pressed={item.id === selected?.id} disabled={Boolean(draft) || catalogBusy}
                onClick={() => {
                  setSelection({ id: item.id });
                  setMutationError('');
                  setNotice('');
                }}>
                <strong>{item.name}</strong><span>{sourceLabels[item.source.kind]}</span>
              </button>
            </li>)}
          </ul>
          {!library.loading && !library.error && visible.length === 0 &&
            <p className="skill-note">{library.data?.length ? '没有匹配的 Skill。' : '暂无 Skill。'}</p>}
        </section>
        <section className="skill-panel skill-detail" aria-label={draft ? 'Skill 编辑' : 'Skill 详情'}>
          {mutationError && <p className="skill-error" role="alert">{mutationError}</p>}
          {notice && <p className="skill-success" role="status">{notice}</p>}
          {busy && draft?.kind !== 'github' && draft?.kind !== 'zip' &&
            <p className="skill-note" role="status">{draft ? '正在保存…' : '正在删除 Skill…'}</p>}
          {draft?.kind === 'local' ? (
            draft.skill
              ? <ExistingSkillEditor skill={draft.skill} busy={busy} onCancel={closeDraft} onSave={input => saveSkill(input, draft.skill)} />
              : <SkillPackageEditor busy={busy} onCancel={closeDraft} onSave={input => saveSkill(input)} />
          ) : draft?.kind === 'file' ? (
            <SkillTextFileEditor file={draft.file} existingPaths={draft.skill.files.map(file => file.path)}
              busy={busy} onCancel={closeDraft} onSave={file => {
                void mutate(signal => write<SkillSummary>(`${skillPath(draft.skill.id)}/files`, 'PUT',
                  { ...file, expectedRevision: draft.skill.revision }, signal));
              }} />
          ) : draft ? (
            <SkillImportForm kind={draft.kind} skill={draft.skill} busy={busy} onCancel={closeDraft} onImport={mutate} />
          ) : selected ? (
            <PackageDetail key={`${selected.id}:${selected.revision}`} selected={selected} agents={agents} refresh={refresh}
              busy={catalogBusy || Boolean(library.error)} editRequested={Boolean(selection.edit)} openDraft={openDraft} mutate={mutate} />
          ) : <p className="skill-note">{selection.linked && library.data ? '链接中的 Skill 不存在。' : '选择 Skill 查看详情。'}</p>}
        </section>
      </div>
    </div>
  </main>;
}

function matchesSkill(skill: SkillSummary, query: string) {
  const needle = query.trim().toLowerCase();
  return skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle);
}

function ExistingSkillEditor({ skill, busy, onCancel, onSave }: {
  skill: SkillSummary; busy: boolean; onCancel: () => void; onSave: (input: LocalSkillInput) => void;
}) {
  const [retry, setRetry] = useState(0);
  const readme = useSkillRead<SkillTextFile>(fileContentPath(skill, 'SKILL.md'), retry);
  if (readme.data) return <SkillPackageEditor skill={skill} original={readme.data.content} busy={busy} onCancel={onCancel} onSave={onSave} />;
  return <>
    <h2>编辑 Skill</h2>
    {readme.error ? <p className="skill-error" role="alert">{readme.error.message}</p>
      : <p className="skill-note" role="status">正在读取 SKILL.md…</p>}
    <div className="skill-actions">
      <button className="secondary-button" onClick={onCancel}>取消</button>
      {readme.error && <button className="secondary-button" onClick={() => setRetry(value => value + 1)}>重试文件</button>}
    </div>
  </>;
}

function PackageDetail({ selected, agents, refresh, busy, editRequested, openDraft, mutate }: {
  selected: SkillSummary; agents: ReturnType<typeof useSkillRead<Agents>>; refresh: number; busy: boolean;
  editRequested: boolean; openDraft: (draft: Draft) => void; mutate: Mutation;
}) {
  const [retry, setRetry] = useState(0);
  const detail = useSkillRead<SkillDetail>(`${skillPath(selected.id)}?revision=${selected.revision}`, refresh + retry);
  const [selectedPath, setSelectedPath] = useState<string>();
  const skill = detail.data;
  const readme = skill?.files.find(file => file.path === 'SKILL.md');
  const tree = useMemo(() => fileTree(skill?.files ?? []), [skill]);
  const canEdit = skill?.source.kind === 'local' && readme?.editable;
  useEffect(() => {
    if (editRequested && canEdit && !busy && !detail.loading && !detail.error) {
      openDraft({ kind: 'local', skill });
    }
  }, [editRequested, canEdit, busy, detail.loading, detail.error, skill, openDraft]);
  if (detail.loading) return <p className="skill-note" role="status">正在读取 Skill 详情…</p>;
  if (detail.error) return <>
    <p className="skill-error" role="alert">{detail.error.message}</p>
    <button className="secondary-button" onClick={() => setRetry(value => value + 1)}>重试详情</button>
  </>;
  if (!skill) return null;
  const source = skill.source;
  const file = skill.files.find(file => file.path === selectedPath);
  const local = source.kind === 'local';

  return <>
    <h2>{skill.name}</h2>
    <dl className="skill-meta">
      <div><dt>来源</dt><dd>{sourceLabels[source.kind]}</dd></div>
      <div><dt>版本</dt><dd><code title={skill.revision}>{shortRevision(skill.revision)}</code></dd></div>
      {source.kind === 'github' && <>
        <div><dt>仓库</dt><dd>{source.repository}</dd></div>
        <div><dt>子目录</dt><dd>{source.directory || '仓库根目录'}</dd></div>
        <div><dt>Git 引用</dt><dd><code>{source.ref}</code></dd></div>
        <div><dt>Git 提交</dt><dd><code title={source.commit}>{shortRevision(source.commit)}</code></dd></div>
      </>}
    </dl>
    {skill.description && <p className="skill-description">{skill.description}</p>}
    {source.kind === 'builtin' ? <p className="skill-note">内置 Skill 由 Harness 管理。</p> :
      <div className="skill-actions skill-package-actions">
        {local && <>
          <button className="secondary-button" disabled={busy || !canEdit} title={canEdit ? undefined : 'SKILL.md 超出在线文本编辑范围'}
            onClick={() => openDraft({ kind: 'local', skill })}>编辑 Skill</button>
          <button className="secondary-button" disabled={busy} onClick={() => openDraft({ kind: 'file', skill })}>添加文本文件</button>
          <button className="secondary-button" disabled={busy} onClick={() => openDraft({ kind: 'zip', skill })}>ZIP 更新包</button>
        </>}
        {source.kind === 'github' && <button className="secondary-button" disabled={busy}
          onClick={() => openDraft({ kind: 'github', skill })}>更新 GitHub 版本</button>}
        <button className="secondary-button skill-danger" disabled={busy} onClick={() => {
          if (!window.confirm(`确定删除 Skill “${skill.name}”？`)) return;
          mutate(async signal => {
            await write<{ ok: true }>(skillPath(skill.id), 'DELETE', { expectedRevision: skill.revision }, signal);
            return { deletedId: skill.id };
          });
        }}>删除 Skill</button>
      </div>}
    <AgentUsage skill={skill} agents={agents} />
    <section className="skill-detail-section" aria-label="文件树">
      <h3>包文件 <span className="skill-note">{skill.files.length}</span></h3>
      <div className="skill-files">
        <FileTree nodes={tree} selected={selectedPath} onSelect={setSelectedPath} disabled={busy} />
        {file ? <FilePreview key={file.path} skill={skill} file={file} busy={busy} openDraft={openDraft} mutate={mutate} />
          : <p className="skill-note">选择文件查看内容。</p>}
      </div>
    </section>
  </>;
}

function AgentUsage({ skill, agents }: { skill: SkillSummary; agents: ReturnType<typeof useSkillRead<Agents>> }) {
  const usage = (agents.data ?? []).flatMap<{ id: string; name: string; revision?: string }>(agent => {
    if (skill.source.kind === 'builtin') return agent.coCellSkillEnabled ? [{ id: agent.id, name: agent.name }] : [];
    const binding = agent.skills.find(item => item.skillId === skill.id);
    return binding ? [{ id: agent.id, name: agent.name, revision: binding.revision }] : [];
  });
  return <section className="skill-detail-section" aria-label="Agent 使用情况">
    <h3>Agent 使用情况</h3>
    {agents.loading ? <p className="skill-note" role="status">正在读取 Agent 使用情况…</p>
      : agents.error ? <p className="skill-error" role="alert">无法读取 Agent 使用情况。{agents.error.message}</p>
      : usage.length ? <ul className="skill-usage">{usage.map(({ id, name, revision }) => <li key={id}>
        <span>{name}</span>
        {revision && <code title={revision}>{shortRevision(revision)}</code>}
        {revision && revision !== skill.revision && <span className="skill-update">有可用更新</span>}
      </li>)}</ul> : <p className="skill-note">暂无 Agent 使用。</p>}
  </section>;
}

type PackageFile = SkillDetail['files'][number];
type FileNode = { label: string; children: Map<string, FileNode> } | { label: string; file: PackageFile };

function fileTree(files: PackageFile[]) {
  const root = new Map<string, FileNode>();
  for (const file of files) {
    const parts = file.path.split('/');
    const label = parts.pop()!;
    let children = root;
    for (const part of parts) {
      let node = children.get(part);
      if (!node || 'file' in node) {
        node = { label: part, children: new Map() };
        children.set(part, node);
      }
      children = node.children;
    }
    children.set(label, { label, file });
  }
  return root;
}

type TreeProps = { nodes: Map<string, FileNode>; selected?: string; onSelect: (path: string) => void; disabled: boolean; depth?: number };
function FileTree({ nodes, selected, onSelect, disabled, depth = 0 }: TreeProps) {
  const style = { paddingInlineStart: 8 + 12 * Math.min(depth, 4) };
  return <ul className={depth === 0 ? 'skill-tree skill-tree-root' : 'skill-tree'}>
    {[...nodes.values()].map(node => <li key={node.label}>
      {'file' in node ? <button aria-label={node.file.path} title={node.file.path} aria-pressed={selected === node.file.path}
        style={style} disabled={disabled} onClick={() => onSelect(node.file.path)}>
        <Icon name="form" size={14} /> <span>{node.label}</span>
      </button> : <details open>
        <summary style={style}>{node.label}</summary>
        <FileTree nodes={node.children} selected={selected} onSelect={onSelect} disabled={disabled} depth={depth + 1} />
      </details>}
    </li>)}
  </ul>;
}

function FilePreview({ skill, file, busy, openDraft, mutate }: {
  skill: SkillDetail; file: PackageFile; busy: boolean; openDraft: (draft: Draft) => void; mutate: Mutation;
}) {
  const [retry, setRetry] = useState(0);
  const preview = useSkillRead<SkillTextFile>(fileContentPath(skill, file.path), retry);
  const binary = preview.error instanceof ApiError && preview.error.status === 415;
  const editable = skill.source.kind === 'local' && file.editable && file.path !== 'SKILL.md';
  return <div className="skill-preview">
    <div className="skill-file-path"><code>{file.path}</code></div>
    <p className="skill-note">{file.size.toLocaleString()} B{file.executable && <> · <span>可执行</span></>}</p>
    {preview.loading ? <p className="skill-note" role="status">正在读取文件…</p> :
      preview.error ? <>
        <p className={binary ? 'skill-note' : 'skill-error'} role={binary ? 'status' : 'alert'}>{preview.error.message}</p>
        {!binary && <button className="secondary-button" onClick={() => setRetry(value => value + 1)}>重试文件</button>}
      </> : preview.data && <>
        {preview.data.content ? <pre>{preview.data.content}</pre> : <p className="skill-note">空文件</p>}
        {editable && <div className="skill-actions">
          <button className="secondary-button" disabled={busy}
            onClick={() => openDraft({ kind: 'file', skill, file: preview.data })}>编辑文件</button>
          <button className="secondary-button skill-danger" disabled={busy} onClick={() => {
            if (!window.confirm(`确定删除文件 “${file.path}”？`)) return;
            mutate(signal => write<SkillSummary>(`${skillPath(skill.id)}/files`, 'DELETE',
              { path: file.path, expectedRevision: skill.revision }, signal));
          }}>删除文件</button>
        </div>}
      </>}
  </div>;
}

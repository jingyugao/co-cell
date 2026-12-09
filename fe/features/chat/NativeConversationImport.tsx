import { useEffect, useRef, useState } from 'react';
import type { AgentKind, ProjectSummary, Session } from '../../../protocol/types';
import { MAX_NATIVE_IMPORT_BATCH } from '../../../protocol/runtime-connector';
import { api, errorMessage } from '../../lib/api';
import { Icon } from '../../components/Icon';
import './NativeConversationImport.css';

type Candidate = { nativeId: string; title: string; updatedAt: string };
type CandidatePage = { conversations: Candidate[]; nextCursor?: string | null };
type Selection = Candidate & { agentKind: AgentKind };
type ImportResult = { requestId: string; session?: Session; error?: string };
const candidateKey = (agentKind: AgentKind, nativeId: string) => `${agentKind}:${nativeId}`;
const engineLabel = (agentKind: AgentKind) => agentKind === 'codex' ? 'Codex' : 'Claude Code';

export default function NativeConversationImport({ project, engines, onClose, onImported }: {
  project: ProjectSummary;
  engines: AgentKind[];
  onClose: () => void;
  onImported: (sessions: Session[], complete: boolean) => Promise<void>;
}) {
  const [agentKind, setAgentKind] = useState<AgentKind>(engines[0] ?? 'codex');
  const [pages, setPages] = useState<Partial<Record<AgentKind, CandidatePage>>>({});
  const [selected, setSelected] = useState<Record<string, Selection>>({});
  const [imported, setImported] = useState<Set<string>>(() => new Set());
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDivElement>(null);
  const base = `/api/projects/${encodeURIComponent(project.id)}/native-conversations`;
  const page = pages[agentKind];

  useEffect(() => {
    if (pages[agentKind]) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true); setError('');
    void api<CandidatePage>(`${base}?agentKind=${encodeURIComponent(agentKind)}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setPages(current => ({ ...current, [agentKind]: result })); })
      .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [base, agentKind, pages]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>('select')?.focus();
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
  }, [busy, onClose]);

  async function more() {
    if (!page?.nextCursor) return;
    const kind = agentKind;
    setLoading(true); setError('');
    try {
      const result = await api<CandidatePage>(`${base}?agentKind=${encodeURIComponent(kind)}&cursor=${encodeURIComponent(page.nextCursor)}`);
      setPages(current => {
        const previous = current[kind];
        if (!previous) return current;
        return { ...current, [kind]: { conversations: [...previous.conversations,
          ...result.conversations.filter(item => !previous.conversations.some(existing => existing.nativeId === item.nativeId))],
        nextCursor: result.nextCursor } };
      });
    } catch (error) { setError(errorMessage(error)); }
    finally { setLoading(false); }
  }

  function toggle(candidate: Candidate, checked: boolean) {
    const key = candidateKey(agentKind, candidate.nativeId);
    setSelected(current => {
      const next = { ...current };
      if (checked) next[key] = { ...candidate, agentKind };
      else delete next[key];
      return next;
    });
  }

  async function importConversations() {
    const choices = Object.values(selected);
    if (!choices.length || !acknowledged || busy) return;
    setBusy(true); setError(''); setRowErrors({});
    const operations = choices.map(choice => {
      const key = `cocell-native-import:${project.id}:${choice.agentKind}:${choice.nativeId}`;
      const requestId = localStorage.getItem(key) || crypto.randomUUID();
      localStorage.setItem(key, requestId);
      return { choice, key, requestId };
    });
    try {
      const data = await api<{ results: ImportResult[] }>(`${base}/batch`, { method: 'POST', body: JSON.stringify({
        confirmed: true, conversations: operations.map(({ choice, requestId }) => ({
          agentKind: choice.agentKind, sourceNativeId: choice.nativeId, requestId,
        })),
      }) });
      const failures: Record<string, string> = {};
      const successes: { key: string; session: Session }[] = [];
      for (const operation of operations) {
        const key = candidateKey(operation.choice.agentKind, operation.choice.nativeId);
        const matches = data.results.filter(result => result.requestId === operation.requestId);
        const result = matches.length === 1 ? matches[0] : undefined;
        if (result?.session && !result.error) {
          successes.push({ key, session: result.session });
          localStorage.removeItem(operation.key);
        } else failures[key] = result?.error || '导入结果未知，请再次确认';
      }
      if (successes.length) {
        setSelected(current => {
          const next = { ...current };
          for (const success of successes) delete next[success.key];
          return next;
        });
        setImported(current => new Set([...current, ...successes.map(success => success.key)]));
      }
      setRowErrors(failures);
      if (Object.keys(failures).length) setError(`有 ${Object.keys(failures).length} 条对话未能确认导入结果，请检查后重试。`);
      if (successes.length) await onImported(successes.map(success => success.session), !Object.keys(failures).length);
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }

  const selectedCount = Object.keys(selected).length;
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="settings-modal native-import-modal" role="dialog" aria-modal="true" aria-labelledby="native-import-title" ref={dialog}>
      <header><h2 id="native-import-title">导入原生对话</h2><button className="icon-button" aria-label="关闭" disabled={busy} onClick={onClose}><Icon name="close" /></button></header>
      <div className="settings-body">
        <p>从 {project.workingDirectory} 选择已有对话。CoCell 将直接使用原会话 ID，网页与命令行会写入同一对话。请先停止命令行中的对话，避免同时写入。</p>
        <label>执行引擎<select aria-label="导入的执行引擎" value={agentKind} disabled={busy || loading} onChange={event => setAgentKind(event.target.value as AgentKind)}>{engines.includes('codex') && <option value="codex">Codex</option>}{engines.includes('claude-code') && <option value="claude-code">Claude Code</option>}</select></label>
        {loading && !page ? <p role="status">正在读取原生对话…</p> : page?.conversations.length ?
          <ul className="native-import-list" aria-label="原生对话列表">{page.conversations.map(item => {
            const key = candidateKey(agentKind, item.nativeId);
            return <li key={key}><label><input type="checkbox" checked={Boolean(selected[key])} disabled={busy || imported.has(key) || (!selected[key] && selectedCount >= MAX_NATIVE_IMPORT_BATCH)} onChange={event => toggle(item, event.target.checked)} />
              <span><strong>{item.title || item.nativeId}</strong><small>{engineLabel(agentKind)} · {item.updatedAt && Number.isFinite(Date.parse(item.updatedAt)) ? new Date(item.updatedAt).toLocaleString('zh-CN') : '时间未知'}{imported.has(key) ? ' · 已导入' : ''}</small></span></label>
              {rowErrors[key] && <span role="alert">{rowErrors[key]}</span>}</li>;
          })}</ul> : <p>{error ? '对话列表暂时不可用。' : '此目录没有可导入的对话。'}</p>}
        {page?.nextCursor && <button type="button" className="secondary-button" disabled={busy || loading} onClick={() => void more()}>{loading ? '加载中…' : '加载更多'}</button>}
        <p role="status">已选择 {selectedCount} / {MAX_NATIVE_IMPORT_BATCH} 条对话</p>
        <label><input type="checkbox" checked={acknowledged} disabled={busy} onChange={event => setAcknowledged(event.target.checked)} />我已确认所选原会话不会在命令行同时写入</label>
        {error && <div className="inline-error" role="alert">{error}</div>}
      </div>
      <footer><span className="footer-spacer" /><button className="secondary-button" disabled={busy} onClick={onClose}>取消</button><button className="primary-button" disabled={busy || !selectedCount || !acknowledged} onClick={() => void importConversations()}>{busy ? '导入中…' : `导入${selectedCount ? ` ${selectedCount} 条对话` : '对话'}`}</button></footer>
    </div>
  </div>;
}

import { Disclosure, FoldScope } from './Disclosure';
import { Fragment, useContext, useEffect, useId, useRef, useState } from 'react';
import type { SubagentConversation } from '../../../protocol/types';
import { Icon } from '../../components/Icon';
import { api } from '../../lib/api';
import type { MarkdownResources } from './Markdown';
import ItemView from './ItemView';
import './SubagentConversations.css';
import ReasoningSummary, { groupThreadItems } from './ReasoningSummary';
import ToolCallGroup from './ToolCallGroup';
import { CompactionBoundaries, isCompactionBoundaryItem } from './CompactionMessage';

type SubagentHistory = { agents: SubagentConversation[]; loaded: boolean; error: boolean };
const initialHistory: SubagentHistory = { agents: [], loaded: false, error: false };

export function useSubagentConversations(sessionId: string | null, running: boolean, ready: boolean) {
  const [history, setHistory] = useState<{ sessionId: string; data: SubagentHistory } | null>(null);
  useEffect(() => {
    if (!sessionId || !ready) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const refresh = async () => {
      let shouldPoll = running;
      try {
        const agents = await api<SubagentConversation[]>(`/api/sessions/${sessionId}/subagents`, { signal: controller.signal });
        shouldPoll ||= agents.some(agent => agent.turns.some(turn => turn.status === 'running'));
        if (active) setHistory({ sessionId, data: { agents, loaded: true, error: false } });
      } catch {
        shouldPoll = true;
        if (active) setHistory(current => ({ sessionId, data: { ...(current?.sessionId === sessionId ? current.data : initialHistory), error: true } }));
      }
      if (active && shouldPoll) timer = setTimeout(() => { void refresh(); }, 5000);
    };
    void refresh();
    return () => { active = false; controller.abort(); if (timer) clearTimeout(timer); };
  }, [sessionId, running, ready]);
  return history?.sessionId === sessionId ? history.data : initialHistory;
}

const stateLabels = { idle: '就绪', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', unknown: '暂无状态' };
const startedAtFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function SubagentHistoryButton({ history, ready, ...resources }: {
  history: SubagentHistory;
  ready: boolean;
  sessionId: string;
} & MarkdownResources) {
  const [open, setOpen] = useState(false);
  const { agents, loaded, error } = history;
  return <>
    <button type="button" className="icon-button subagent-shortcut" aria-haspopup="dialog" aria-expanded={open}
      title="查看子代理" onClick={() => setOpen(true)}>
      <Icon name="branch" size={16} />子代理{loaded && <span className="subagent-count">{agents.length}</span>}
    </button>
    {open && <SubagentHistoryDialog agents={agents} loaded={loaded} error={error} ready={ready}
      onClose={() => setOpen(false)} {...resources} />}
  </>;
}

function SubagentHistoryDialog({ agents, loaded, error, ready, sessionId, onClose, ...resources }: SubagentHistory & {
  ready: boolean;
  sessionId: string;
  onClose: () => void;
} & MarkdownResources) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pinKey = `cocell-subagent-pin:${sessionId}`;
  const [pinnedThreadId, setPinnedThreadId] = useState(() => {
    try { return localStorage.getItem(pinKey); } catch { return null; }
  });
  const orderedAgents = [...agents].reverse();
  const pinnedIndex = orderedAgents.findIndex(agent => agent.threadId === pinnedThreadId);
  if (pinnedIndex > 0) orderedAgents.unshift(...orderedAgents.splice(pinnedIndex, 1));

  function togglePin(threadId: string) {
    const next = pinnedThreadId === threadId ? null : threadId;
    setPinnedThreadId(next);
    try {
      if (next) localStorage.setItem(pinKey, next);
      else localStorage.removeItem(pinKey);
    } catch { /* The dialog can still pin when browser storage is unavailable. */ }
  }

  useEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const notice = !ready ? 'Sandbox 就绪后将加载子代理消息。'
    : error ? '子代理对话暂时无法加载，正在自动重试。'
      : !loaded ? '正在加载子代理…' : !agents.length ? '此对话还没有子代理。' : '';

  return <dialog ref={ref} className="subagent-dialog" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header>
      <h2 id={titleId}>子代理</h2>
      {loaded && <span className="subagent-count">{agents.length}</span>}
      <button type="button" className="icon-button" aria-label="关闭子代理" onClick={onClose}><Icon name="close" /></button>
    </header>
    <div className="subagent-dialog-body">
      {notice && <p className="subagent-dialog-notice" role="status">{notice}</p>}
      <SubagentCards agents={orderedAgents} showStartTime pin={{ threadId: pinnedThreadId, toggle: togglePin }}
        sessionId={sessionId} {...resources} onOpenFile={resources.onOpenFile && (file => {
          onClose();
          resources.onOpenFile?.(file);
        })} />
    </div>
  </dialog>;
}

type TranscriptResources = { sessionId?: string } & MarkdownResources;

function SubagentCards({ agents, showStartTime = false, pin, ...resources }: TranscriptResources & {
  agents: SubagentConversation[];
  showStartTime?: boolean;
  pin?: { threadId: string | null; toggle: (threadId: string) => void };
}) {
  const groupId = useId();
  return agents.map(agent => <SubagentCard key={agent.threadId} agent={agent} showStartTime={showStartTime}
    pinned={pin?.threadId === agent.threadId} onTogglePin={pin && (() => pin.toggle(agent.threadId))}
    groupId={showStartTime ? groupId : undefined} {...resources} />);
}

function SubagentCard({ agent, showStartTime, groupId, pinned, onTogglePin, ...resources }: TranscriptResources & {
  agent: SubagentConversation;
  showStartTime: boolean;
  groupId?: string;
  pinned: boolean;
  onTogglePin?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const name = agent.nickname || agent.path.split('/').at(-1) || agent.threadId;
  const state = agent.turns.at(-1)?.status ?? 'unknown';
  const date = new Date(agent.startedAt);
  const hasStartTime = showStartTime && Number.isFinite(date.getTime());
  return <div className={`subagent-card${onTogglePin ? ' pinnable' : ''}${pinned ? ' pinned' : ''}`}>
    <Disclosure idKey={`agent:${agent.threadId}`} name={groupId} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="subagent-avatar" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
        <span className="subagent-identity">
          <strong title={agent.path}>{name}</strong>
          {hasStartTime && <time dateTime={agent.startedAt}>{startedAtFormat.format(date)}</time>}
          {agent.path !== agent.threadId && <small title={agent.path}>{agent.path}</small>}
        </span>
        <span className={`subagent-status ${state}`}>{stateLabels[state]}</span>
        <Icon name="chevron" size={14} />
      </summary>
      {open && <SubagentTranscript agent={agent} {...resources} />}
    </Disclosure>
    {onTogglePin && <button type="button" className="icon-button subagent-pin" aria-label={`置顶 ${name}`}
      aria-pressed={pinned} title={pinned ? '取消置顶' : '置顶子代理'} onClick={onTogglePin}><Icon name="pin" size={16} /></button>}
  </div>;
}

function SubagentTranscript({ agent, ...resources }: TranscriptResources & { agent: SubagentConversation }) {
  const scope = useContext(FoldScope);
  return <div className="subagent-transcript">{agent.turns.map(turn => <FoldScope.Provider key={turn.id} value={scope && JSON.stringify([scope, agent.threadId, turn.id])}>
    {groupThreadItems(turn.items, new Set(turn.compactions?.map(boundary => boundary.beforeItemIndex)), true).map(group => <Fragment key={group.type === 'item' ? group.item.id : group.items[0].id}>
      <CompactionBoundaries turn={turn} index={group.startIndex} threadId={agent.threadId} {...resources} />
      {group.type === 'reasoning'
        ? <ReasoningSummary pending={turn.status === 'running' && group.startIndex + group.items.length === turn.items.length} entries={group.items.map(item => ({ item, timestamp: turn.itemTimestamps?.[item.id] ?? turn.startedAt }))} {...resources} />
        : group.type === 'tools' ? <ToolCallGroup turnStatus={turn.status} entries={group.items.map(item => ({ item, timestamp: turn.itemTimestamps?.[item.id] ?? turn.startedAt }))} {...resources} />
          : isCompactionBoundaryItem(turn, group.startIndex) ? null : <ItemView item={group.item} turnStatus={turn.status} timestamp={turn.itemTimestamps?.[group.item.id] ?? turn.startedAt} threadId={agent.threadId} {...resources} />}
    </Fragment>)}
    <CompactionBoundaries turn={turn} index={turn.items.length} threadId={agent.threadId} {...resources} />
  </FoldScope.Provider>)}
    {!agent.turns.some(turn => turn.items.length || turn.compactions?.length) && <p className="subagent-empty">暂无子代理消息。</p>}
  </div>;
}

export default function SubagentConversations({ agents, ...resources }: TranscriptResources & { agents: SubagentConversation[] }) {
  if (!agents.length) return null;
  return <section className="subagent-group" aria-label="子代理对话">
    <Disclosure idKey="agents"><summary className="subagent-group-title"><Icon name="chat" size={15} /><strong>子代理对话</strong><span>{agents.length}</span> {agents.map(agent => stateLabels[agent.turns.at(-1)?.status ?? 'unknown']).join(' · ')}</summary>
    <SubagentCards agents={agents} {...resources} /></Disclosure>
  </section>;
}

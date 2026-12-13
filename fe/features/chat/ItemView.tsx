import { Disclosure, LongText } from './Disclosure';
import type { ThreadItem } from '../../../protocol/agent-protocol';
import type { ReactNode } from 'react';
import type { Turn } from '../../../protocol/types';
import { Icon } from '../../components/Icon';
import Markdown, { MarkdownLink, type MarkdownResources } from './Markdown';
import ToolDetails from './ToolDetails';
import ReasoningSummary from './ReasoningSummary';
import CompactionMessage from './CompactionMessage';

const formatTime = (value?: string) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '';

export default function ItemView({ item, highlighted, turnStatus, timestamp, sessionId, threadId, projectId, workingDirectory, onOpenFile }: { item: ThreadItem; highlighted?: boolean; turnStatus: Turn['status']; timestamp?: string; sessionId?: string; threadId?: string } & MarkdownResources) {
  const resources = { projectId, workingDirectory, onOpenFile };
  const time = formatTime(timestamp);
  const withTime = (node: ReactNode) => <>{node}{time && <time className="message-time" dateTime={timestamp}>{time}</time>}</>;
  const turnEnded = turnStatus === 'cancelled' || turnStatus === 'failed' || turnStatus === 'completed';
  const endedLabel = turnStatus === 'cancelled' ? '已停止' : turnStatus === 'failed' ? '已中断' : '已结束';
  switch (item.type) {
    case 'context_compaction': return <CompactionMessage itemId={item.id} status={item.status} turnEnded={turnEnded}
      timestamp={timestamp} sessionId={sessionId} threadId={threadId} {...resources} />;
    case 'user_message': return <div className="user-message"><LongText idKey={`item:${item.id}`} text={item.text}><p>{item.text}</p></LongText></div>;
    case 'agent_message': return <div className="agent-message">{withTime(<LongText reveal={highlighted} idKey={`item:${item.id}`} text={item.text}><Markdown text={item.text} {...resources} /></LongText>)}</div>;
    case 'plan': return <div className="agent-message"><small>计划</small>{withTime(<LongText reveal={highlighted} idKey={`item:${item.id}`} text={item.text}><Markdown text={item.text} {...resources} /></LongText>)}</div>;
    case 'reasoning': return <ReasoningSummary entries={[{ item, timestamp }]} pending={turnStatus === 'running'} {...resources} />;
    case 'command_execution': return <Disclosure idKey={`tool:${item.id}`} className={`tool-card ${item.status === 'in_progress' && turnEnded ? 'ended' : item.status}`}><summary><Icon name="terminal" /><span className="tool-label">运行命令</span><code className="command-preview">{item.command.slice(0, 240)}</code><span className="tool-state">{item.status === 'in_progress' ? (turnStatus === 'unknown' ? '完成状态未知' : turnEnded ? endedLabel : <span className="spinner" />) : item.exit_code === 0 ? <Icon name="check" size={14} /> : `exit ${item.exit_code ?? '—'}`}</span><Icon name="chevron" size={13} /></summary><LongText idKey={`output:${item.id}`} text={item.command + '\n\n' + item.aggregated_output}><pre className="terminal-output">$ {item.command}{'\n\n'}{item.aggregated_output || (item.status === 'in_progress' && !turnEnded ? '等待命令输出…' : '（无输出）')}</pre></LongText><ToolDetails item={item} /></Disclosure>;
    case 'file_change': return <Disclosure idKey={`tool:${item.id}`} className={`tool-card ${item.status}`}><summary><Icon name="code" /><span>修改了 {item.changes.length} 个文件</span><span className="tool-state">{item.status === 'failed' ? '失败' : <Icon name="check" size={14} />}</span><Icon name="chevron" size={13} /></summary><div className="file-list">{item.changes.map((change, i) => <div key={i}><span className={`file-badge ${change.kind}`}>{change.kind === 'add' ? '+' : change.kind === 'delete' ? '−' : 'M'}</span><MarkdownLink href={(change.path.startsWith('/') ? change.path : `./${change.path}`).split('/').map(encodeURIComponent).join('/')} resources={resources}><code>{change.path}</code></MarkdownLink></div>)}</div><ToolDetails item={item} /></Disclosure>;
    case 'mcp_tool_call': {
      return <Disclosure idKey={`tool:${item.id}`} className={`tool-card ${item.status === 'in_progress' && turnEnded ? 'ended' : item.status}`}><summary><Icon name="code" /><span>{[item.server, item.tool].join(' / ').slice(0, 240)}</span><span className="tool-state">{item.status === 'in_progress' ? (turnStatus === 'unknown' ? '完成状态未知' : turnEnded ? endedLabel : <span className="spinner" />) : item.status === 'failed' ? '失败' : <Icon name="check" size={14} />}</span><Icon name="chevron" size={13} /></summary><ToolDetails item={item} /></Disclosure>;
    }
    case 'web_search': return <Disclosure idKey={`tool:${item.id}`} className="tool-card"><summary><Icon name="globe" /><span>搜索网页</span><span className="muted">{item.query.slice(0, 240)}</span></summary><ToolDetails item={item} /></Disclosure>;
    case 'todo_list': return <LongText reveal={highlighted} idKey={`item:${item.id}`} text={item.items.map(todo => todo.text).join('\n')}><div className="todo-list">{item.items.map((todo, i) => <div key={i} className={todo.completed ? 'done' : ''}><span className="todo-check">{todo.completed && <Icon name="check" size={12} />}</span>{todo.text}</div>)}</div></LongText>;
    case 'error': return <div className="inline-error"><LongText reveal={highlighted} idKey={`item:${item.id}`} text={item.message}>{item.message}</LongText></div>;
  }
  // Preserve visibility if the server emits a newly supported item type.
  const unknownItem = item as { id: string; type: string; status?: string };
  return <Disclosure idKey={`tool:${unknownItem.id}`} className="tool-card"><summary><Icon name="code" /><span>{unknownItem.type}</span><span className="tool-state">{unknownItem.status || ''}</span><Icon name="chevron" size={13} /></summary><ToolDetails item={item} /></Disclosure>;
}

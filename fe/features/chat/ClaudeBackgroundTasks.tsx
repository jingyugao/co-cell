import { useEffect, useId, useRef, useState } from 'react';
import type { ClaudeBackgroundLog, ClaudeBackgroundTask, ClaudeBackgroundTasks as TaskList } from '../../../protocol/claude-background-tasks';
import { Icon } from '../../components/Icon';
import { api, errorMessage } from '../../lib/api';
import './ClaudeBackgroundTasks.css';

const labels = {
  running: '运行中', waiting: '等待输入', completed: '已完成', failed: '失败',
  stopped: '已停止', cancelled: '已取消', unknown: '状态未知',
};
const format = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const readTimeout = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(12_000)]);

function TaskTime({ value }: { value?: string }) {
  return value ? <time dateTime={value}>{format.format(new Date(value))}</time> : <span>未知</span>;
}

function TaskLog({ path }: { path: string }) {
  const [log, setLog] = useState({ text: '', status: 'loading' });
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const controller = new AbortController();
    let cursor: string | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      if (controller.signal.aborted) return;
      let next = 2_000;
      try {
        const page = await api<ClaudeBackgroundLog>(path + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
          { signal: readTimeout(controller.signal) });
        if (controller.signal.aborted) return;
        if (page.status === 'available') {
          cursor = page.cursor;
          next = page.hasMore ? 50 : next;
          setLog(current => ({ status: page.status, text: ((page.reset ? '' : current.text) + page.text).slice(-64 * 1024) }));
        } else setLog(current => ({ ...current, status: page.status }));
      } catch {
        if (!controller.signal.aborted) setLog(current => ({ ...current, status: 'unavailable' }));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => { void read(); }, next);
      }
    };
    queueMicrotask(() => { void read(); });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path]);
  useEffect(() => {
    if (follow.current && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [log.text]);
  return <>
    {log.status === 'loading' && <p role="status">正在读取日志…</p>}
    {log.status === 'missing' && <p role="status">日志暂不可用，文件尚未生成或已清理。</p>}
    {log.status === 'unavailable' && <p role="status">暂时无法读取日志。</p>}
    {log.status === 'available' && !log.text && <p role="status">暂无日志输出。</p>}
    {log.text && <pre ref={output} tabIndex={0} aria-label="任务日志" onScroll={event => {
      const el = event.currentTarget;
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 16;
    }}>{log.text}</pre>}
  </>;
}

function TaskRow({ task, path, expanded, toggle }: { task: ClaudeBackgroundTask; path: string; expanded: boolean; toggle: () => void }) {
  const logId = useId();
  return <li className="background-task">
    <div className="background-task-heading">
      <strong>{task.name || task.action || task.id}</strong>
      <span className="background-task-state" data-status={task.status}>{labels[task.status]}</span>
    </div>
    <div className="background-task-meta">
      <code title="任务 ID">{task.id}</code>{task.sessionId && task.sessionId !== task.id && <code title="原生会话 ID">{task.sessionId}</code>}
    </div>
    <div className="background-task-meta">
      <span>开始 <TaskTime value={task.startedAt} /></span><span>最近活动 <TaskTime value={task.lastActivityAt} /></span>
    </div>
    {task.action && task.action !== task.name && task.name && <p>{task.action}</p>}
    <p>{task.summary || <span className="muted">暂无输出摘要</span>}</p>
    <button type="button" className="secondary-button" aria-expanded={expanded} aria-controls={expanded ? logId : undefined}
      onClick={toggle}>{expanded ? '收起日志' : '查看日志'}</button>
    {expanded && <div id={logId} className="background-task-log"><TaskLog path={path} /></div>}
  </li>;
}

function TaskPanel({ path, panelId, revision, onClose }: { path: string; panelId: string; revision: string; onClose: () => void }) {
  const [tasks, setTasks] = useState<TaskList>();
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string>();
  const refresh = useRef<() => void>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    const read = async () => {
      if (pending || controller.signal.aborted) return;
      clearTimeout(timer);
      pending = true;
      try {
        const result = await api<TaskList>(path, { signal: readTimeout(controller.signal) });
        if (controller.signal.aborted) return;
        setTasks(result);
        setError('');
      } catch (failure) {
        if (controller.signal.aborted) return;
        setTasks(current => current && { status: 'unavailable', tasks: current.tasks.map(task =>
          ['running', 'waiting'].includes(task.status) ? { ...task, status: 'unknown' } : task) });
        setError(errorMessage(failure));
      } finally {
        pending = false;
        if (!controller.signal.aborted) timer = setTimeout(() => { void read(); }, 5_000);
      }
    };
    refresh.current = () => { void read(); };
    return () => { refresh.current = undefined; controller.abort(); clearTimeout(timer); };
  }, [path]);
  useEffect(() => { refresh.current?.(); }, [path, revision]);

  const heading = panelId + '-heading';
  return <section id={panelId} className="background-tasks-panel" aria-labelledby={heading}>
    <div className="background-tasks-heading">
      <h2 id={heading}>后台任务</h2>
      <button type="button" className="icon-button" aria-label="关闭后台任务" onClick={onClose}><Icon name="close" size={16} /></button>
    </div>
    {error && <p role="status">后台任务暂不可用。{error}</p>}
    {!error && tasks?.status === 'unavailable' && <p role="status">暂时无法读取 Claude 的后台任务状态。</p>}
    {tasks?.historyUnavailable && <p role="status">此会话的原生任务历史暂不可用。</p>}
    {!tasks && !error && <p role="status">正在查看后台任务…</p>}
    {tasks?.status === 'available' && !tasks.historyUnavailable && !tasks.tasks.length && <p>暂无后台任务。</p>}
    <ul>{tasks?.tasks.map(task => <TaskRow key={task.id} task={task} expanded={expanded === task.id}
      toggle={() => setExpanded(current => current === task.id ? undefined : task.id)}
      path={path + '/' + encodeURIComponent(task.id) + '/logs'} />)}</ul>
  </section>;
}

export default function ClaudeBackgroundTasks({ sessionId, revision }: { sessionId: string; revision: string }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={toggle} type="button" className={`icon-button background-tasks-toggle${open ? ' pressed' : ''}`}
      aria-label="后台任务" title="后台任务" aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => setOpen(value => !value)}>
      <Icon name="terminal" size={16} /><span>后台任务</span>
    </button>
    {open && <TaskPanel panelId={panelId} path={'/api/sessions/' + encodeURIComponent(sessionId) + '/background-tasks'}
      revision={revision} onClose={() => { setOpen(false); toggle.current?.focus(); }} />}
  </>;
}

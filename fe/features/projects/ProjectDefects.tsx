import { useEffect, useRef, useState } from 'react';
import type { DefectRepair, ProjectDefect } from '../../../protocol/defect-types';
import { projectDefectsPath } from '../../../protocol/defect-types';
import type { ProjectSummary } from '../../../protocol/types';
import { canEnterProject } from '../../../util/project-sandbox';
import { api } from '../../lib/api';
import { Icon } from '../../components/Icon';
import { projectDisplayName } from '../../../util/project-types';
import './ProjectDefects.css';

function repairStatus(repair: DefectRepair | undefined) {
  if (!repair) return '未启动';
  if (repair.archived) return '会话已归档';
  if (repair.waitingForInput) return '等待补充';
  if (repair.status === 'running') return '执行中';
  if (repair.status === 'failed') return '本轮失败';
  if (repair.status === 'cancelled') return '本轮已停止';
  if (repair.status === 'completed') return '本轮已结束';
  if (repair.submission === 'unconfirmed') return '首轮提交待确认';
  if (repair.submission === 'ready') return '待提交首轮任务';
  return '已启动';
}

export function ProjectDefects({ project, onBack, onMenu, onOpenSession }: {
  project: ProjectSummary;
  onBack: () => void;
  onMenu: () => void;
  onOpenSession: (id: string) => Promise<void>;
}) {
  const [defects, setDefects] = useState<ProjectDefect[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState<string | null>(null);
  const request = useRef<string | null>(null);
  const active = useRef(false);
  const path = projectDefectsPath(project.id);
  const writable = canEnterProject(project) && project.executionMode === 'sandbox';

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setLoading(true);
    api<ProjectDefect[]>(path, { signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) setDefects(rows);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取缺陷列表失败');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [path, refresh]);

  async function open(defect: ProjectDefect, start: boolean) {
    if (request.current) return;
    request.current = defect.key;
    setStarting(defect.key);
    setError('');
    try {
      const repair = start
        ? await api<DefectRepair>(`${path}/${defect.key}/repair`, { method: 'POST' })
        : defect.repair;
      if (!active.current || !repair) return;
      setDefects(current => current?.map(row => row.key === defect.key ? { ...row, repair } : row) ?? null);
      if (repair.submission === 'unconfirmed' && start) {
        setError('首轮任务提交结果待确认，请打开会话检查执行记录。');
      } else if (!start) await onOpenSession(repair.sessionId);
    } catch (reason) {
      if (active.current) setError(reason instanceof Error ? reason.message : '打开修复会话失败');
    } finally {
      request.current = null;
      if (active.current) setStarting(null);
    }
  }

  return <main className="main-pane defect-page">
    <header className="defect-heading">
      <button type="button" className="icon-button defect-menu" onClick={onMenu} aria-label="打开导航"><Icon name="menu" /></button>
      <button type="button" className="secondary-button" onClick={onBack}>返回项目</button>
      <div><h1>缺陷</h1><a href={project.requirementUrl ?? undefined} target="_blank" rel="noopener noreferrer">{projectDisplayName(project)} ↗</a></div>
    </header>
    <div className="defect-toolbar">
      <span>{defects ? `共 ${defects.length} 条缺陷` : null}</span>
      <button type="button" className="secondary-button" disabled={loading || Boolean(starting)} onClick={() => setRefresh(value => value + 1)}>刷新</button>
    </div>
    {error && <p className="error-banner" role="alert">{error}</p>}
    {loading && <p role="status">正在读取飞书缺陷…</p>}
    {!loading && defects?.length === 0 && <p>此需求暂无关联缺陷。</p>}
    {defects && defects.length > 0 && <ul className="defect-rows" aria-label="需求关联缺陷">
      {defects.map(defect => {
        const canStart = writable && (!defect.repair || (defect.repair.submission === 'ready' && !defect.repair.archived));
        return <li className="defect-row" key={defect.key}>
          <div><a href={defect.url} target="_blank" rel="noopener noreferrer">{defect.title} ↗</a>
            <small>#{defect.id}</small>
          </div>
          <div><small>CoCell 进度</small>{repairStatus(defect.repair)}</div>
          <div className="defect-actions">
            {canStart && <button type="button" className="primary-button" disabled={loading || Boolean(starting)}
              onClick={() => void open(defect, true)}>{starting === defect.key ? '启动中…' : defect.repair ? '提交首轮任务' : '开始修复'}</button>}
            {defect.repair && <button type="button" className="secondary-button" disabled={loading || Boolean(starting)}
              onClick={() => void open(defect, false)}>查看会话</button>}
          </div>
        </li>;
      })}
    </ul>}
  </main>;
}

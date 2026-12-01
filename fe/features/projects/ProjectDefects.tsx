import { useEffect, useRef, useState } from 'react';
import type { DefectOperator, DefectRepair, ProjectDefect } from '../../../protocol/defect-types';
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
  const [includeOperators, setIncludeOperators] = useState(false);
  const [selectedOperator, setSelectedOperator] = useState<DefectOperator | null>(null);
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
    api<ProjectDefect[]>(includeOperators ? `${path}?includeOperators=1` : path, { signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) setDefects(rows);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取缺陷列表失败');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [path, refresh, includeOperators]);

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

  const operatorMap = new Map<string, DefectOperator>();
  for (const defect of defects ?? []) {
    for (const operator of defect.operators ?? []) operatorMap.set(operator.key, operator);
  }
  if (selectedOperator && !operatorMap.has(selectedOperator.key)) operatorMap.set(selectedOperator.key, selectedOperator);
  const operators = [...operatorMap.values()].sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  const nameCounts = new Map<string, number>();
  for (const { name } of operators) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const visible = selectedOperator
    ? defects?.filter(defect => defect.operators?.some(operator => operator.key === selectedOperator.key))
    : defects;

  return <main className="main-pane defect-page">
    <header className="defect-heading">
      <button type="button" className="icon-button defect-menu" onClick={onMenu} aria-label="打开导航"><Icon name="menu" /></button>
      <button type="button" className="secondary-button" onClick={onBack}>返回项目</button>
      <div><h1>缺陷</h1><a href={project.requirementUrl ?? undefined} target="_blank" rel="noopener noreferrer">{projectDisplayName(project)} ↗</a></div>
    </header>
    <div className="defect-toolbar">
      <span>{visible ? `共 ${visible.length} 条缺陷` : null}</span>
      <div className="defect-toolbar-actions">
        {includeOperators ? <label>处理人
          <select value={selectedOperator?.key ?? ''} disabled={loading || Boolean(starting)}
            onChange={event => setSelectedOperator(operatorMap.get(event.target.value) ?? null)}>
            <option value="">全部处理人</option>
            {operators.map(({ key, name }) => <option key={key} value={key}>
              {nameCounts.get(name) === 1 ? name : `${name} (${key.slice(-6)})`}
            </option>)}
          </select>
        </label> : <button type="button" className="secondary-button" disabled={loading || !defects?.length || Boolean(starting)}
          onClick={() => setIncludeOperators(true)}>按处理人筛选</button>}
        <button type="button" className="secondary-button" disabled={loading || Boolean(starting)} onClick={() => setRefresh(value => value + 1)}>刷新</button>
      </div>
    </div>
    {error && <p className="error-banner" role="alert">{error}</p>}
    {loading && <p role="status">{includeOperators ? '正在读取飞书缺陷和处理人…' : '正在读取飞书缺陷…'}</p>}
    {!loading && visible?.length === 0 && <p>{selectedOperator ? '此处理人暂无关联缺陷。' : '此需求暂无关联缺陷。'}</p>}
    {visible && visible.length > 0 && <ul className="defect-rows" aria-label="需求关联缺陷">
      {visible.map(defect => {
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

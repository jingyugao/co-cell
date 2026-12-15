import NotificationFold from './NotificationFold';
import { Disclosure, FoldScope, LongText } from './Disclosure';
import UserInputCard, { type OnUserInputAnswered } from './UserInputCard';
import { memo } from 'react';
import type { Session, SubagentConversation } from '../../../protocol/types';
import type { UserInputRequest } from '../../../protocol/user-input-types';
import { userInputReplyDisplayText } from '../../../util/user-input';
import { Mark, Icon } from '../../components/Icon';
import type { FileSelection } from './Markdown';
import TurnContextStatus from './TurnContextStatus';
import TurnItems from './TurnItems';
import TurnProgress from './TurnProgress';

const statusLabels: Record<Session['status'], string> = { unknown: '尚未读取', idle: '就绪', running: '执行中', completed: '已完成', failed: '执行失败', cancelled: '已停止' };
const dateTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '—';
const basename = (path: string) => path.replace(/[\\/]$/, '').split(/[\\/]/).pop() || '工作目录';

type BillingSelection = { blockId: string; turnId: string; itemIds?: string[] } | null;

/** Keep prompt-only state updates out of the expensive Markdown and tool-call tree. */
export function ConversationHistory({ session, latestProgress, billingSelection, projectReadOnly, subagents, onUserInputAnswered, onNativeAnswer, onOpenFile }: {
  session: Session;
  latestProgress?: import('../../../protocol/project-coordinator').CoordinatorProgress;
  billingSelection: BillingSelection;
  projectReadOnly: boolean;
  subagents: SubagentConversation[];
  onUserInputAnswered: OnUserInputAnswered;
  onNativeAnswer?: (request: UserInputRequest, answer: string, answers: string[]) => Promise<void>;
  onOpenFile: (file: FileSelection) => void;
}) {
  const scope = JSON.stringify([session.id, session.threadId]);
  const newestFirst = [...session.turns].reverse();
  const parents = new Map(subagents.map(agent => [agent.threadId, newestFirst.find(turn =>
    turn.turnOrigin !== 'task_notification' && Date.parse(agent.startedAt) >= Date.parse(turn.startedAt)
    && (turn.completedAt ? Date.parse(agent.startedAt) <= Date.parse(turn.completedAt) : turn.status === 'running'))]));
  return <FoldScope.Provider key={scope} value={scope}><div className="turn-list">
    {session.agentKind === 'claude-code' && <Disclosure idKey="history-help" className="muted turn-note">
      <summary>Claude 历史显示说明</summary>部分附件、子会话或压缩历史暂不支持显示
    </Disclosure>}
    {session.extraRunningTurns?.filter(extra => !session.turns.some(turn => turn.id === extra.id ||
      (turn.nativeTurnId ?? turn.id) === (extra.nativeTurnId ?? extra.id))).map(extra =>
      <aside key={extra.id} className="turn-note">较早的任务仍在运行
        {extra.userInputRequests?.filter(request => request.status === 'pending').map(request =>
          <UserInputCard key={request.id} request={request} sessionId={session.id} turnId={extra.id}
            readOnly={projectReadOnly} onAnswered={onUserInputAnswered} onNativeAnswer={onNativeAnswer} />)}
      </aside>)}
    {session.turns.map(turn => <FoldScope.Provider key={turn.id} value={JSON.stringify([scope, turn.id])}><article id={`turn-${turn.id}`} className="turn">
    <NotificationFold turn={turn} sessionId={session.id} latest={latestProgress} selected={billingSelection?.turnId === turn.id}>
    {turn.turnOrigin === 'task_notification' ? <div className="muted turn-note notification-text" role="note">
      {turn.prompt} <time className="message-time" dateTime={turn.startedAt}>{dateTime(turn.startedAt)}</time>
      {turn.taskNotification?.summary && <p>摘要：{turn.taskNotification.summary}</p>}
      {turn.taskNotification?.result && <><strong>处理结果</strong><pre>{turn.taskNotification.result}</pre></>}
      {turn.taskNotification?.report && <><strong>任务报告</strong><pre>{turn.taskNotification.report}</pre></>}
    </div> : <div id={`turn-${turn.id}-item-user-input`} className={`user-message${billingSelection?.turnId === turn.id && billingSelection.itemIds?.includes('user-input') ? ' billing-item-selected' : ''}`}>
      <LongText idKey="prompt" reveal={billingSelection?.turnId === turn.id && billingSelection.itemIds?.includes('user-input')} text={turn.prompt}><p>{userInputReplyDisplayText(turn.prompt)}</p></LongText><TurnContextStatus turn={turn} agentKind={session.agentKind} />
      <time className="message-time user-time" dateTime={turn.startedAt}>{dateTime(turn.startedAt)}</time>
      {turn.images.length > 0 && <div className="sent-images">{turn.images.map((path, index) => <span key={index}><Icon name="attach" size={13} />{basename(path)}</span>)}</div>}
    </div>}
    <div className="assistant-header"><Mark small /><strong>CoCell</strong><span>{turn.taskNotification && turn.status === 'completed' ? (turn.taskNotification.reporting === 'completed' ? '汇报已完成' : '汇报未完成') : turn.clientFailure ? '发送未确认' : turn.status === 'running' ? '正在处理你的任务' : turn.turnOrigin === 'terminal' && !turn.completedAt ? '完成状态未知' : statusLabels[turn.status]}</span>{turn.completedAt && <time className="message-time" dateTime={turn.completedAt}>{dateTime(turn.completedAt)}</time>}</div>
    <div className="turn-items">
      <TurnItems sessionId={session.id} readOnly={projectReadOnly} onUserInputAnswered={onUserInputAnswered} onNativeAnswer={onNativeAnswer}
        highlightedItemIds={billingSelection?.turnId === turn.id ? billingSelection.itemIds : undefined}
        subagents={subagents.filter(agent => parents.get(agent.threadId) === turn)}
        turn={turn} projectId={session.settings.executionMode === 'sandbox' ? session.projectId : undefined}
        workingDirectory={session.settings.workingDirectory} onOpenFile={onOpenFile} />
      {turn.error && <div className="inline-error"><LongText idKey="error" text={turn.error}>{turn.error}</LongText></div>}<TurnProgress turn={turn} />
      {turn.status === 'cancelled' && <div className="muted turn-note">任务已停止，可以继续发送消息。</div>}
    </div>
    {turn.usage && <div className="usage">输入 {turn.usage.input_tokens.toLocaleString()} · 输出 {turn.usage.output_tokens.toLocaleString()} tokens · 缓存 {turn.usage.cached_input_tokens.toLocaleString()}</div>}
    </NotificationFold>
  </article></FoldScope.Provider>)}</div></FoldScope.Provider>;
}

export default memo(ConversationHistory);

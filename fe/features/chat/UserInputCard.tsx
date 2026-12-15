import { Disclosure } from './Disclosure';
import { useState } from 'react';
import type { Session } from '../../../protocol/types';
import type { UserInputRequest } from '../../../protocol/user-input-types';
import { api, errorMessage } from '../../lib/api';
import './UserInputCard.css';
export type OnUserInputAnswered = (session: Session, turnId: string, requestId: string) => void;

function statusLabel(request: UserInputRequest) {
  if (request.status === 'pending') return '等待回答';
  if (request.status === 'answered') return '已回答';
  if (request.deliveryStatus === 'accepted') return '已发送，等待同步';
  return request.deliveryStatus === 'unknown' || request.deliveryStatus === 'sending' ? '答案接收状态待确认' : '回答已收到';
}

export default function UserInputCard({ request, sessionId, turnId, readOnly = false, onAnswered, onNativeAnswer }: { request: UserInputRequest; sessionId: string; turnId: string; readOnly?: boolean; onAnswered: OnUserInputAnswered; onNativeAnswer?: (request: UserInputRequest, answer: string, answers: string[]) => Promise<void> }) {
  const [selected, setSelected] = useState(() => request.questions.map(q => q.options?.[0] ?? ''));
  const [custom, setCustom] = useState(() => request.questions.map(() => ''));
  const [saving, setSaving] = useState(false); const [error, setError] = useState('');
  const answers = request.questions.map((q,i) => custom[i]?.trim() || selected[i]);
  const displayedAnswer = request.answer || request.answers?.join('\n\n');
  async function submit() {
    if (readOnly || saving || answers.some(answer => !answer)) return;
    setSaving(true);
    setError('');
    try {
      const answer = answers.length === 1 ? answers[0] : answers.map((a, i) => `${i + 1}. ${request.questions[i].title}\n${a}`).join('\n\n');
      if (onNativeAnswer) await onNativeAnswer(request, answer, answers);
      else {
        const updated = await api<Session>(`/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/user-input/${encodeURIComponent(request.id)}`, {
          method: 'POST', body: JSON.stringify({ answer, answers }),
        });
        if (updated.id !== sessionId) throw new Error('回答回执与会话不匹配，请检查会话状态');
        onAnswered(updated, turnId, request.id);
      }
    } catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  }
  return <section className="user-input-card" aria-label="CoCell 的问题"><header><strong>CoCell 想问你</strong><span role="status">{statusLabel(request)}</span></header>{request.status === 'pending' ? <>{request.questions.map((q,i) => <fieldset key={i} disabled={readOnly || saving}><legend>{q.title}</legend>{q.options?.map(option => <label key={option} className="user-input-option"><input type="radio" name={`${request.id}-${i}`} checked={selected[i] === option && !custom[i]} onChange={() => { setSelected(v => v.map((x,j) => j===i?option:x)); setCustom(v => v.map((x,j) => j===i?'':x)); }} />{option}</label>)}<label className="user-input-custom">{q.options ? '或输入其他回答' : '你的回答'}<textarea rows={2} maxLength={20000} value={custom[i]} onChange={e => setCustom(v => v.map((x,j) => j===i?e.target.value:x))} /></label></fieldset>)}<button type="button" className="primary-button" disabled={readOnly || saving || answers.some(answer => !answer)} onClick={() => void submit()}>{saving ? '正在发送…' : '发送回答'}</button></> : request.status === 'queued' && request.deliveryStatus === 'accepted' && !displayedAnswer
    ? <p>{request.questions[0]?.title}</p>
    : displayedAnswer && (request.status === 'answered'
    ? <Disclosure idKey={`answer:${request.id}`}><summary>{request.questions[0]?.title}</summary><p className="user-input-answer">{displayedAnswer}</p></Disclosure>
    : <p className="user-input-answer">{displayedAnswer}</p>)}{request.status === 'pending' && error && <div className="inline-error" role="alert">{error}</div>}</section>;
}

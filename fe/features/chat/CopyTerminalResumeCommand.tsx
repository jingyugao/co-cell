import { useEffect, useState } from 'react';
import type { ProjectSummary, Session } from '../../../protocol/types';
import { Icon } from '../../components/Icon';

export function terminalResumeCommand(project: Pick<ProjectSummary, 'id' | 'hostExecution'> | null,
  session: Pick<Session, 'projectId' | 'agentKind' | 'threadId' | 'settings'> | null) {
  if (project?.hostExecution !== 'connector' || session?.projectId !== project.id
    || session.agentKind !== 'claude-code' || session.settings.executionMode !== 'local') return;
  const { threadId, settings: { workingDirectory } } = session;
  if (!threadId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId)
    || !workingDirectory.startsWith('/') || /[\x00-\x1f\x7f]/.test(workingDirectory)) return;
  const quotedDirectory = "'" + workingDirectory.replaceAll("'", "'\\''") + "'";
  return `cd ${quotedDirectory} && claude --resume ${threadId}`;
}

export default function CopyTerminalResumeCommand({ command, onError }: { command: string; onError: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      setCopied(false);
      onError();
    }
  }

  const label = copied ? '已复制终端恢复命令' : '复制终端恢复命令';
  return <button type="button" className="icon-button" title={label} aria-label={label} onClick={() => void copy()}>
    <Icon name={copied ? 'check' : 'copy'} />
  </button>;
}
